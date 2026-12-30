import { describe, expect, it } from "vitest";
import { buildBody, parseAnswer, type Turn } from "./providers";
import { TOOLS } from "./tools";

describe("assistant wire formats", () => {
  it("speaks Anthropic Messages with tool_use / tool_result", () => {
    const raw = [
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "text", text: "Looking." },
      { type: "tool_use", id: "tu1", name: "find_params", input: { query: "SERIAL0" } },
    ];
    const a = parseAnswer("anthropic", { content: raw, stop_reason: "tool_use" });
    expect(a).toMatchObject({ text: "Looking.", stop: "tools", calls: [{ id: "tu1", name: "find_params", input: { query: "SERIAL0" } }] });
    const turns: Turn[] = [{ role: "user", text: "hi" }, { role: "assistant", text: a.text, calls: a.calls, raw: a.raw }, { role: "tool", results: [{ id: "tu1", content: "[]" }] }];
    const body = buildBody("anthropic", "claude-sonnet-5-5", "sys", turns, TOOLS) as Record<string, any>;
    expect(body.system).toBe("sys");
    expect(body.output_config).toEqual({ effort: "medium" });
    expect(body.messages[1].content).toEqual(raw); // thinking blocks go back unchanged
    expect(body.messages[2].content[0]).toEqual({ type: "tool_result", tool_use_id: "tu1", content: "[]" });
    expect(body.tools[0]).toHaveProperty("input_schema");
    expect(buildBody("anthropic", "claude-haiku-4-5", "s", [], []) as object).not.toHaveProperty("output_config");
    expect(parseAnswer("anthropic", { content: [], stop_reason: "refusal" }).stop).toBe("refusal");
  });

  it("speaks OpenAI Chat Completions (also Ollama)", () => {
    const a = parseAnswer("custom", {
      choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "param_details", arguments: '{"name":"SERIAL0_BAUD"}' } }] } }],
    });
    expect(a.calls).toEqual([{ id: "c1", name: "param_details", input: { name: "SERIAL0_BAUD" } }]);
    const body = buildBody("openai", "gpt-5.5", "sys", [{ role: "user", text: "q" }, { role: "assistant", text: "", calls: a.calls, raw: a.raw }, { role: "tool", results: [{ id: "c1", content: "{}" }] }], TOOLS) as Record<string, any>;
    expect(body.messages[0]).toEqual({ role: "system", content: "sys" });
    expect(body.messages[2].tool_calls[0].id).toBe("c1");
    expect(body.messages[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "{}" });
    expect(body.tools[0].type).toBe("function");
    expect(parseAnswer("openai", { choices: [{ finish_reason: "stop", message: { content: " ok " } }] })).toMatchObject({ text: "ok", stop: "done" });
    // Broken arguments don't throw.
    expect(parseAnswer("openai", { choices: [{ message: { tool_calls: [{ id: "x", function: { name: "get_vehicle", arguments: "{oops" } }] } }] }).calls[0].input).toEqual({});
  });
});
