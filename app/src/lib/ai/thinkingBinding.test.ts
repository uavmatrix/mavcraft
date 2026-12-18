// Claude binds each thinking block to the conversation it was made in (system
// prompt, tools, earlier messages). A system prompt that changed between
// questions made the next question fail with "Invalid `signature` in
// `thinking` block ... bound to a different conversation". These tests keep
// the system prompt fixed and check the one retry without old thinking.
import { describe, expect, it, vi } from "vitest";

vi.mock("../core", async (orig) => {
  const real = await orig<typeof import("../core")>();
  return { ...real, inTauri: false };
});

import { converse } from "./agent";
import { isThinkingBindingError, withoutThinking, type Turn } from "./providers";
import type { AiContext } from "./tools";

function ctx(over: Partial<NonNullable<AiContext["vehicle"]>> = {}): AiContext {
  return {
    vehicle: { id: "udp#1:1", name: "Copter 1", sysid: 1, firmware: "ardupilot", class: "copter", armed: false, mode: "STABILIZE", release: null, board: null, ...over },
    params: {},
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

const BINDING = {
  code: "http",
  detail:
    'HTTP 400: messages.3.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block".',
};

type Body = { system: string; messages: { role: string; content: unknown }[] };

/** Answers with a thinking block and text, like Claude 5 models do. */
function answer(text: string) {
  return { content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text }], stop_reason: "end_turn" };
}

const hasThinking = (b: Body) => b.messages.some((m) => Array.isArray(m.content) && (m.content as { type: string }[]).some((c) => c.type === "thinking"));

describe("thinking blocks stay valid across questions", () => {
  it("keeps the system prompt the same while the vehicle, page and language change", async () => {
    const bodies: Body[] = [];
    const send = vi.fn(async (_p: string, _u: string, body: unknown) => {
      bodies.push(body as Body);
      return answer("ok");
    });
    const a = await converse("anthropic", "claude-sonnet-5-5", "", [], "what mode am I in?", () => ctx(), send, { language: "en", view: "fly" });
    await converse("anthropic", "claude-sonnet-5-5", "", a.turns, "and now?", () => ctx({ armed: true, mode: "LOITER" }), send, { language: "nb", view: "setup" });
    expect(bodies[1].system).toBe(bodies[0].system);
    expect(bodies[0].system).not.toMatch(/STABILIZE|disarmed|<mavcraft_context>\n/);
    // The changing context rides in front of each question instead.
    const users = bodies[1].messages.filter((m) => m.role === "user").map((m) => String(m.content));
    expect(users[0]).toMatch(/<mavcraft_context>[\s\S]*disarmed, mode STABILIZE[\s\S]*<\/mavcraft_context>\n\nwhat mode am I in\?$/);
    expect(users[1]).toMatch(/ARMED, mode LOITER/);
    expect(users[1]).toMatch(/setup view/);
    expect(users[1]).toMatch(/"nb"/);
    // The earlier question is sent byte for byte as it was the first time.
    expect(bodies[1].messages[0]).toEqual(bodies[0].messages[0]);
    // And the earlier thinking is replayed unchanged.
    expect(hasThinking(bodies[1])).toBe(true);
  });

  it("asks once more without old thinking when the provider refuses it, and keeps the history that way", async () => {
    const bodies: Body[] = [];
    let n = 0;
    const send = vi.fn(async (_p: string, _u: string, body: unknown) => {
      bodies.push(JSON.parse(JSON.stringify(body)));
      n++;
      if (n === 2) throw BINDING;
      return answer(`answer ${n}`);
    });
    const a = await converse("anthropic", "claude-sonnet-5-5", "", [], "first", () => ctx(), send, { language: "en", view: "fly" });
    const b = await converse("anthropic", "claude-sonnet-5-5", "", a.turns, "second", () => ctx(), send, { language: "en", view: "fly" });
    expect(send).toHaveBeenCalledTimes(3);
    expect(hasThinking(bodies[1])).toBe(true);
    expect(hasThinking(bodies[2])).toBe(false);
    expect(b.text).toBe("answer 3");
    // The earlier answer's text is still there; only the thinking went.
    expect(JSON.stringify(bodies[2].messages[1])).toMatch(/answer 1/);
    // Old thinking is gone from the kept history; the new answer's own thinking stays.
    const assistants = b.turns.filter((t) => t.role === "assistant") as Extract<Turn, { role: "assistant" }>[];
    expect((assistants[0].raw as { type: string }[]).map((x) => x.type)).toEqual(["text"]);
    expect((assistants[1].raw as { type: string }[]).map((x) => x.type)).toEqual(["thinking", "text"]);
  });

  it("retries only once, and never for other errors", async () => {
    const history = (await converse("anthropic", "claude-sonnet-5-5", "", [], "first", () => ctx(), async () => answer("a"), { language: "en", view: "fly" })).turns;
    const always = vi.fn(async () => {
      throw BINDING;
    });
    await expect(converse("anthropic", "claude-sonnet-5-5", "", history, "q", () => ctx(), always, { language: "en", view: "fly" })).rejects.toBe(BINDING);
    expect(always).toHaveBeenCalledTimes(2);
    const other = { code: "http", detail: "HTTP 400: messages.0: bad request" };
    const once = vi.fn(async () => {
      throw other;
    });
    await expect(converse("anthropic", "claude-sonnet-5-5", "", history, "q", () => ctx(), once, { language: "en", view: "fly" })).rejects.toBe(other);
    expect(once).toHaveBeenCalledTimes(1);
  });

  it("recognises the error and strips only thinking", () => {
    expect(isThinkingBindingError(BINDING)).toBe(true);
    expect(isThinkingBindingError(new Error("Invalid `signature` in `thinking` block."))).toBe(true);
    expect(isThinkingBindingError({ code: "auth", detail: "HTTP 401: invalid x-api-key" })).toBe(false);
    const turns: Turn[] = [
      { role: "user", text: "q" },
      { role: "assistant", text: "", calls: [], raw: [{ type: "redacted_thinking", data: "x" }] },
      { role: "assistant", text: "a", calls: [{ id: "t1", name: "get_vehicle", input: {} }], raw: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "a" }, { type: "tool_use", id: "t1", name: "get_vehicle", input: {} }] },
      { role: "tool", results: [{ id: "t1", content: "{}" }] },
      { role: "assistant", text: "b", calls: [], raw: { role: "assistant", content: "b" } },
    ];
    const out = withoutThinking(turns);
    expect(out).toHaveLength(4);
    expect((out[1] as Extract<Turn, { role: "assistant" }>).raw).toEqual([{ type: "text", text: "a" }, { type: "tool_use", id: "t1", name: "get_vehicle", input: {} }]);
    // OpenAI-style turns are left alone.
    expect(out[3]).toBe(turns[4]);
  });
});
