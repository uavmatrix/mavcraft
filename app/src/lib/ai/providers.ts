// Request bodies and answers for the two wire formats the assistant speaks:
// Anthropic's Messages API and OpenAI's Chat Completions (also spoken by
// Ollama, LM Studio, vLLM and most company proxies). Pure functions; the
// HTTP request itself is made by the app shell (src-tauri/src/ai.rs).
import type { AiProvider } from "./settings";
import type { ToolDef } from "./tools";

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** One step of a conversation, in a provider-neutral shape. */
export type Turn =
  | { role: "user"; text: string }
  /** `raw`: the provider's own message, sent back unchanged (keeps thinking blocks valid). */
  | { role: "assistant"; text: string; calls: ToolCall[]; raw: unknown }
  | { role: "tool"; results: { id: string; content: string; isError?: boolean }[] };

export interface Answer {
  text: string;
  calls: ToolCall[];
  /** The provider's own message; null when it answered nothing, which it wouldn't take back in the history. */
  raw: unknown;
  /** "refusal": the model declined; "length": cut off. */
  stop: "done" | "tools" | "refusal" | "length";
}

const wire = (p: AiProvider) => (p === "anthropic" ? "anthropic" : "openai");

/** Effort is understood by Claude 5-family models; older ones reject it. */
const takesEffort = (model: string) => /^claude-(opus|sonnet|haiku|fable|mythos)-5/.test(model);

export function buildBody(provider: AiProvider, model: string, system: string, turns: Turn[], tools: ToolDef[]): unknown {
  if (wire(provider) === "anthropic") {
    const messages: unknown[] = [];
    for (const t of turns) {
      if (t.role === "user") messages.push({ role: "user", content: t.text });
      else if (t.role === "assistant") messages.push({ role: "assistant", content: (t.raw as unknown[]) ?? [{ type: "text", text: t.text }] });
      else
        messages.push({
          role: "user",
          content: t.results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.content, ...(r.isError ? { is_error: true } : {}) })),
        });
    }
    return {
      model,
      max_tokens: 8000,
      system,
      messages,
      tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema })),
      ...(takesEffort(model) ? { output_config: { effort: "medium" } } : {}),
    };
  }
  const messages: unknown[] = [{ role: "system", content: system }];
  for (const t of turns) {
    if (t.role === "user") messages.push({ role: "user", content: t.text });
    else if (t.role === "assistant") messages.push(t.raw ?? { role: "assistant", content: t.text });
    else for (const r of t.results) messages.push({ role: "tool", tool_call_id: r.id, content: r.content });
  }
  return {
    model,
    messages,
    tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })),
  };
}

function parseArgs(s: unknown): Record<string, unknown> {
  if (s && typeof s === "object") return s as Record<string, unknown>;
  try {
    const v = JSON.parse(String(s ?? "{}"));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export function parseAnswer(provider: AiProvider, json: unknown): Answer {
  const j = (json ?? {}) as Record<string, any>;
  if (wire(provider) === "anthropic") {
    // Claude can answer with an empty text block, but refuses to be sent one.
    const content = (Array.isArray(j.content) ? j.content : []).filter((b: any) => b?.type !== "text" || b.text?.trim()) as any[];
    const text = content
      .filter((b) => b?.type === "text")
      .map((b) => String(b.text ?? ""))
      .join("")
      .trim();
    const calls = content.filter((b) => b?.type === "tool_use").map((b) => ({ id: String(b.id), name: String(b.name), input: parseArgs(b.input) }));
    const stop = j.stop_reason === "refusal" ? "refusal" : j.stop_reason === "max_tokens" ? "length" : calls.length ? "tools" : "done";
    const said = content.some((b) => !/thinking$/.test(b?.type));
    return { text, calls, raw: said ? content : null, stop };
  }
  const choice = Array.isArray(j.choices) ? j.choices[0] : null;
  const msg = choice?.message ?? {};
  const calls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
    .filter((c: any) => c?.function?.name)
    .map((c: any, i: number) => ({ id: String(c.id ?? `call_${i}`), name: String(c.function.name), input: parseArgs(c.function.arguments) }));
  const text = typeof msg.content === "string" ? msg.content.trim() : "";
  const stop = choice?.finish_reason === "length" ? "length" : choice?.finish_reason === "content_filter" ? "refusal" : calls.length ? "tools" : "done";
  // Send back what the server sent, with tool call ids it can match.
  const raw = !text && !calls.length ? null : { role: "assistant", content: msg.content ?? null, ...(calls.length ? { tool_calls: calls.map((c: ToolCall) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}) };
  return { text, calls, raw, stop };
}

/**
 * Claude refuses to replay a thinking block under a different conversation
 * prefix (system prompt, tools or earlier messages changed):
 * "Invalid `signature` in `thinking` block. The block is bound to a different conversation."
 */
export function isThinkingBindingError(e: unknown): boolean {
  const o = (e ?? {}) as { detail?: unknown; message?: unknown };
  const s = [o.detail, o.message, typeof e === "string" ? e : ""].map((x) => (typeof x === "string" ? x : "")).join(" ");
  return /thinking/i.test(s) && /signature|different conversation|block_binding/i.test(s);
}

const THINKING = new Set(["thinking", "redacted_thinking"]);

/** The history with every thinking block taken out of the assistant turns (answers and tool calls stay). */
export function withoutThinking(turns: Turn[]): Turn[] {
  const out: Turn[] = [];
  for (const t of turns) {
    if (t.role !== "assistant" || !Array.isArray(t.raw)) {
      out.push(t);
      continue;
    }
    const raw = (t.raw as { type?: string }[]).filter((b) => !THINKING.has(b?.type ?? ""));
    // A turn that was only thinking has nothing left to send (the API joins the user turns around it).
    if (raw.length) out.push({ ...t, raw });
  }
  return out;
}
