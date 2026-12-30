// The assistant can't reach the vehicle: whatever the model asks for, no
// call goes to the app's vehicle bridge. Every function of `core` is a spy
// here; a full conversation with proposals, made-up tools and staging leaves
// them all untouched.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
vi.mock("../core", async (orig) => {
  const real = await orig<typeof import("../core")>();
  const spy = new Proxy({} as Record<string, unknown>, {
    get: (_t, k: string) => (...a: unknown[]) => {
      calls.push(`core.${k}(${JSON.stringify(a)})`);
      return Promise.resolve(null);
    },
  });
  return { ...real, core: spy, inTauri: false };
});

import { ask, clearChat, converse, MAX_ROUNDS, stopAsking, useChat } from "./agent";
import { stageInParams } from "./apply";
import { settingRows } from "./settingStores";
import { useParamStage, takeStaged } from "./stage";
import { useApp } from "../store";
import type { AiContext } from "./tools";

function ctx(): AiContext {
  return {
    vehicle: { id: "udp#1:1", name: "Copter 1", sysid: 1, firmware: "ardupilot", class: "copter", armed: true, mode: "LOITER", release: null, board: null },
    params: { SERIAL0_BAUD: { name: "SERIAL0_BAUD", value: 115, ptype: 4, index: 0 } },
    defaults: {},
    docs: {},
    messages: [],
    vehicles: [],
    vehicleLinks: {},
    telemetry: null,
    appSettings: [],
    settingsIndex: [],
    modes: [],
    plan: null,
    panels: [],
    share: { params: true, settings: true, messages: true, telemetry: false, mission: true, logs: true },
  };
}

/** A fake Anthropic model that plays the given rounds of tool calls, then answers. */
function fakeModel(rounds: { name: string; input: Record<string, unknown> }[][]) {
  let i = 0;
  const bodies: unknown[] = [];
  const send = vi.fn(async (_p: string, _u: string, body: unknown) => {
    bodies.push(body);
    const round = rounds[i++];
    if (!round) return { content: [{ type: "text", text: "Done. Press Write in Params." }], stop_reason: "end_turn" };
    return { content: round.map((c, n) => ({ type: "tool_use", id: `t${i}_${n}`, name: c.name, input: c.input })), stop_reason: "tool_use" };
  });
  return { send, bodies };
}

beforeEach(() => {
  calls.length = 0;
  useParamStage.getState().set({ pending: {}, fromAssistant: {} });
});

describe("assistant conversation", () => {
  it("proposes but never touches the vehicle, even when the model tries", async () => {
    const m = fakeModel([
      [
        { name: "find_params", input: { query: "SERIAL0" } },
        { name: "set_param", input: { name: "SERIAL0_BAUD", value: 57 } },
        { name: "arm", input: {} },
      ],
      [{ name: "propose_param_change", input: { name: "SERIAL0_BAUD", value: 57, why: "57600 is the closest rate" } }],
    ]);
    const r = await converse("anthropic", "claude-sonnet-5-5", "", [], "set serial0 baud to 57000", ctx, m.send, { language: "en", view: "fly" });
    expect(r.proposals).toEqual([expect.objectContaining({ kind: "param", name: "SERIAL0_BAUD", to: 57, warnings: ["armed", "usbPort"] })]);
    expect(r.text).toBe("Done. Press Write in Params.");
    // The made-up tools were answered with an error, not run.
    const toolTurn = r.turns.find((t) => t.role === "tool")!;
    expect(toolTurn.role === "tool" && toolTurn.results.filter((x) => x.isError).length).toBe(2);
    expect(calls).toEqual([]);
  });

  it("staging puts the value in the Params page's edits, still unsent", () => {
    useApp.setState({ t: { sysid: 1, compid: 1 } as never, linkUrl: "udp" });
    expect(stageInParams([{ kind: "param", vehicle: "udp#1:1", name: "SERIAL0_BAUD", from: 115, to: 57, reboot: true, why: "", warnings: [] }])).toBe(true);
    expect(useApp.getState().view).toBe("params");
    expect(useApp.getState().paramFilter).toBe("SERIAL0_BAUD");
    expect(takeStaged("udp#1:1")).toEqual({ SERIAL0_BAUD: 57 });
    expect(calls).toEqual([]);
  });

  it("a suggestion checked against one vehicle is never staged on another", () => {
    useApp.setState({ t: { sysid: 2, compid: 1 } as never, linkUrl: "udp" });
    expect(stageInParams([{ kind: "param", vehicle: "udp#1:1", name: "SERIAL0_BAUD", from: 115, to: 57, reboot: true, why: "", warnings: [] }])).toBe(false);
    expect(useParamStage.getState().pending).toEqual({});
    // Staged for vehicle 1, then the Params page shows vehicle 2: dropped, not taken.
    useApp.setState({ t: { sysid: 1, compid: 1 } as never });
    stageInParams([{ kind: "param", vehicle: "udp#1:1", name: "SERIAL0_BAUD", from: 115, to: 57, reboot: true, why: "", warnings: [] }]);
    expect(takeStaged("udp#2:1")).toEqual({});
    expect(useParamStage.getState().fromAssistant).toEqual({});
    useApp.setState({ t: null });
  });

  it("stops after MAX_ROUNDS and leaves a valid history", async () => {
    const m = fakeModel(Array.from({ length: 20 }, () => [{ name: "get_vehicle", input: {} }]));
    const r = await converse("anthropic", "claude-sonnet-5-5", "", [], "loop", ctx, m.send, { language: "en", view: "fly" });
    expect(m.send).toHaveBeenCalledTimes(MAX_ROUNDS + 1);
    expect(r.turns[r.turns.length - 1].role).toBe("tool");
    expect(calls).toEqual([]);
  });

  it("does not offer tools the user didn't share", async () => {
    const m = fakeModel([]);
    const c = () => ({ ...ctx(), share: { params: false, settings: false, messages: false, telemetry: false, mission: false, logs: false } });
    await converse("openai", "gpt-5.5", "", [], "hi", c, m.send, { language: "en", view: "fly" });
    const names = (m.bodies[0] as { tools: { function: { name: string } }[] }).tools.map((t) => t.function.name);
    expect(names.sort()).toEqual(["find_settings", "get_vehicle", "list_vehicles", "open_page", "propose_button", "show_setting", "show_vehicle", "troubleshoot", "vehicle_modes"]);
  });

  it("changes nothing more once it is stopped while it reads a log", async () => {
    const m = fakeModel([
      [
        { name: "read_log", input: { log: "latest" } },
        { name: "change_setting", input: { id: "messages.position", value: "top", why: "" } },
      ],
    ]);
    let stopped = false;
    const digest = vi.fn(async () => {
      // Stop is pressed while the log is read.
      stopped = true;
      return { duration_s: 60 };
    });
    const logs = { library: async () => [{ path: "/logs/a.bin", name: "a.bin", kind: "bin" as const, size: 1, modified_us: 1, start_us: 1, duration_s: 60 }], digest, query: async () => ({}), appLog: async () => [] };
    const applySetting = vi.fn(() => true);
    const c = () => ({ ...ctx(), appSettings: settingRows() });
    const r = await converse("anthropic", "claude-sonnet-5-5", "", [], "look at the log and move the messages", c, m.send, { language: "en", view: "fly", applySetting, logs }, () => stopped);
    expect(digest).toHaveBeenCalled();
    expect(applySetting).not.toHaveBeenCalled();
    expect(r.proposals).toEqual([]);
    // Both calls still have an answer, so the history stays valid.
    const last = r.turns[r.turns.length - 1];
    expect(last.role === "tool" && last.results.map((x) => !!x.isError)).toEqual([false, true]);
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("still knows the question after an error or Stop", async () => {
    clearChat();
    const sent: string[][] = [];
    const answer = (text: string) => ({ content: [{ type: "text", text }], choices: [{ message: { content: text } }] });
    const send = (reply: () => Promise<unknown>) => (_p: string, _u: string, body: unknown) => {
      const { messages } = body as { messages: { role: string; content: unknown }[] };
      sent.push(messages.filter((x) => x.role === "user").map((x) => String(x.content).split("\n\n").pop()!));
      return reply();
    };
    await ask("Why does it drift?", send(() => Promise.reject({ code: "server" })));
    expect(useChat.getState().items.at(-1)?.error?.key).toBe("ai.err.server");
    await ask("Try again", send(() => {
      stopAsking();
      return Promise.resolve(answer("late"));
    }));
    await ask("And now?", send(() => Promise.resolve(answer("Check the compass."))));
    expect(sent.at(-1)).toEqual(["Why does it drift?", "Try again", "And now?"]);
    // Every question is followed by an answer turn, which some servers insist on.
    expect(useChat.getState().turns.map((x) => x.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(useChat.getState().busy).toBe(false);
    clearChat();
  });
});
