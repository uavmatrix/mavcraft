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
import { vehicleKey } from "./context";
import { settingRows } from "./settingStores";
import { useParamStage, takeStaged } from "./stage";
import { useFleet } from "../fleet";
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

  it("a suggestion stays when the link of another vehicle closes", () => {
    const own = "tcpout:10.0.0.2:5760";
    useFleet.setState({ vehicles: [{ sysid: 1, link: "udp" }, { sysid: 2, link: own }] as never });
    useApp.setState({ t: { sysid: 2, compid: 1 } as never, linkUrl: "udp" });
    const key = vehicleKey();
    expect(key).toBe(`${own}#2:1`);
    // Vehicle 1's link was the first one: the app's link is now vehicle 2's.
    useFleet.setState({ vehicles: [{ sysid: 2, link: own }] as never });
    useApp.setState({ linkUrl: own });
    expect(vehicleKey()).toBe(key);
    // Not in the fleet yet: the app's link.
    useFleet.setState({ vehicles: [] });
    useApp.setState({ linkUrl: "udp" });
    expect(vehicleKey()).toBe("udp#2:1");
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

  describe("after an answer that isn't one", () => {
    type Msg = { role: string; content: unknown };
    /** Answers in turn and keeps the messages of each request. */
    function model(...answers: unknown[]) {
      const sent: Msg[][] = [];
      const send = vi.fn(async (_p: string, _u: string, body: unknown) => {
        sent.push((body as { messages: Msg[] }).messages);
        return answers.shift();
      });
      return { send, sent };
    }
    const meta = { language: "en", view: "fly" };
    const said = { content: [{ type: "text", text: "It is in Loiter." }], stop_reason: "end_turn" };
    const empty = (m: Msg) => !m.content || (Array.isArray(m.content) && (!m.content.length || m.content.some((b) => b.type === "text" && !b.text.trim())));

    it("sends no empty turn back, which Claude refuses the whole chat for", async () => {
      for (const content of [[], [{ type: "text", text: "" }], [{ type: "text", text: "\n" }], [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "" }]]) {
        const m = model({ content: [{ type: "text", text: "" }, { type: "tool_use", id: "t1", name: "get_vehicle", input: {} }], stop_reason: "tool_use" }, { content, stop_reason: "end_turn" }, said);
        const a = await converse("anthropic", "claude-sonnet-5-5", "", [], "which one is it?", ctx, m.send, meta);
        expect(a.text).toBe("");
        const b = await converse("anthropic", "claude-sonnet-5-5", "", a.turns, "and its mode?", ctx, m.send, meta);
        expect(b.text).toBe("It is in Loiter.");
        expect(m.sent[2].map((x) => x.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
        expect(m.sent[2].filter(empty)).toEqual([]);
      }
    });

    it("sends no empty turn back to an OpenAI server", async () => {
      const m = model({ choices: [{ message: { content: null }, finish_reason: "stop" }] }, { choices: [{ message: { content: "Loiter." }, finish_reason: "stop" }] });
      const a = await converse("openai", "gpt-5.5", "", [], "which one is it?", ctx, m.send, meta);
      const b = await converse("openai", "gpt-5.5", "", a.turns, "and its mode?", ctx, m.send, meta);
      expect(b.text).toBe("Loiter.");
      expect(m.sent[1].filter(empty)).toEqual([]);
    });

    it("leaves a declined question out of the next one, and runs none of its tool calls", async () => {
      const setting = { type: "tool_use", id: "t9", name: "change_setting", input: { id: "messages.position", value: "top", why: "" } };
      const m = model(said, { content: [{ type: "text", text: "Half an ans" }, setting], stop_reason: "refusal" }, said);
      const c = () => ({ ...ctx(), appSettings: settingRows() });
      const applySetting = vi.fn(() => true);
      const a = await converse("anthropic", "claude-sonnet-5-5", "", [], "first", c, m.send, meta);
      const b = await converse("anthropic", "claude-sonnet-5-5", "", a.turns, "declined", c, m.send, { ...meta, applySetting });
      expect([b.stop, b.text, applySetting.mock.calls.length]).toEqual(["refusal", "", 0]);
      const d = await converse("anthropic", "claude-sonnet-5-5", "", b.turns, "next", c, m.send, meta);
      expect(d.text).toBe("It is in Loiter.");
      expect(JSON.stringify(m.sent[2])).not.toContain("declined");
      expect(JSON.stringify(m.sent[2])).toContain("first");
    });

    it("doesn't run half a tool call when the answer is cut off", async () => {
      const c = () => ({ ...ctx(), appSettings: settingRows() });
      const args = { id: "messages.position", value: "top", why: "" };
      const claude = { content: [{ type: "text", text: "Moving it" }, { type: "tool_use", id: "t9", name: "change_setting", input: args }], stop_reason: "max_tokens" };
      const openai = { choices: [{ message: { content: "Moving it", tool_calls: [{ id: "c1", type: "function", function: { name: "change_setting", arguments: JSON.stringify(args).slice(0, -9) } }] }, finish_reason: "length" }] };
      for (const [provider, cut, next] of [["anthropic", claude, said], ["openai", openai, { choices: [{ message: { content: "It is in Loiter." }, finish_reason: "stop" }] }]] as const) {
        const m = model(cut, next);
        const applySetting = vi.fn(() => true);
        const a = await converse(provider, "m", "", [], "move the messages", c, m.send, { ...meta, applySetting });
        expect([a.stop, a.text, a.proposals, applySetting.mock.calls.length, m.sent.length]).toEqual(["length", "Moving it", [], 0, 1]);
        // The next question still works: the cut call has its answer.
        const b = await converse(provider, "m", "", a.turns, "and its mode?", c, m.send, meta);
        expect(b.text).toBe("It is in Loiter.");
        expect(JSON.stringify(m.sent[1])).toContain("cut off at the length limit");
      }
    });
  });
});
