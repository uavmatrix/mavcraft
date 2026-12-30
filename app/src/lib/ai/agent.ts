// The assistant's conversation: send the question, run the tools the model
// asks for on a fresh snapshot, and loop until it answers. Tools only read
// or propose (tools.ts); proposals become cards the user may act on.
import { create } from "zustand";
import { aiCore } from "../core";
import i18n from "../../i18n";
import { useApp } from "../store";
import { buildBody, isThinkingBindingError, parseAnswer, withoutThinking, type Turn } from "./providers";
import { contextNote, systemPrompt } from "./prompt";
import { modelOf, shareOf, useAiPrefs, type AiProvider } from "./settings";
import { runTool, toolsFor, type AiContext, type Proposal, type ToolResult } from "./tools";
import { appLogSource, LOG_TOOL_NAMES, runLogTool, type LogSource } from "./logTools";
import type { MissionItem } from "../core";
import { airspaceTitle, limitsText } from "../airspace";
import { checkMissionAirspace, type AirspaceResult } from "../airspaceCheck";
import { snapshot } from "./context";
import { applySetting } from "./apply";
import { errorOf, type AiError } from "./errors";
import { loadArduPilotDocs, useParamDocs } from "../paramDocs";
import { loadPx4Meta, usePx4Meta } from "../px4";

/** Checks a drafted mission against airspace (the Plan view's check); injected so tests need no map data. */
export type AirspaceCheck = (items: MissionItem[]) => Promise<AirspaceResult>;

/** Add the airspace check's findings to a mission draft, for the model and the card. */
async function withAirspace(r: ToolResult, check: AirspaceCheck) {
  if (r.proposal?.kind !== "mission") return;
  const notChecked = () => {
    if (r.proposal?.kind === "mission") r.proposal = { ...r.proposal, airspace: { conflicts: [], near: [], checked: false } };
    r.content = { ...(r.content as object), airspace: "NOT checked (the airspace check or layer is off, or there is no airspace data): tell the user to check airspace themselves" };
  };
  try {
    const { conflicts, near, checked } = await check(r.proposal.draft.items);
    if (!checked) return notChecked();
    const air = {
      conflicts: conflicts.map((c) => `${airspaceTitle(c.airspace)} (${limitsText(c.airspace)}), rows ${c.from}-${c.to}`),
      near: near.map((n) => `${n.airport.name || n.airport.ident} ${Math.round(n.distM)} m away`),
      checked: true,
    };
    r.proposal = { ...r.proposal, airspace: air };
    r.content = { ...(r.content as object), airspace: air.conflicts.length || air.near.length ? air : "clear of the airspace MavCraft shows on the map" };
  } catch {
    notChecked();
  }
}

/** At most this many tool rounds per question. */
/**
 * An everyday MavCraft setting (not one that decides whether warnings are
 * seen or heard) changes as soon as the model asks, and the card offers Undo.
 * The model is told what really happened.
 */
function applyNow(r: ToolResult, apply?: (p: Extract<Proposal, { kind: "setting" }>) => boolean) {
  const p = r.proposal;
  if (p?.kind !== "setting" || p.change !== "now" || !apply) return;
  if (!apply(p)) {
    r.content = { error: "the setting did not change; give the user the button to it (show_setting)" };
    r.isError = true;
    r.proposal = undefined;
    return;
  }
  // The same object the card's Undo is keyed by.
  p.applied = true;
  r.content = { changed: true, from: p.fromLabel, to: p.toLabel, where: p.where, note: "Done: it is changed now, and the user has an Undo button on the card. Say what you changed in one short sentence (the setting's name and new value). Don't list manual steps." };
}

export const MAX_ROUNDS = 8;

export interface ChatItem {
  id: number;
  role: "user" | "assistant";
  text: string;
  /** Tools the assistant looked at for this answer (shown small). */
  looked: string[];
  proposals: Proposal[];
  /** i18n key of an error, and the provider's words. */
  error?: AiError;
}

interface ChatStore {
  items: ChatItem[];
  turns: Turn[];
  busy: boolean;
  /** Provider, model, server and sharing the conversation was held under (a change starts afresh). */
  with: string | null;
  set: (p: Partial<ChatStore>) => void;
}

export const useChat = create<ChatStore>((set) => ({ items: [], turns: [], busy: false, with: null, set: (p) => set(p) }));

let nextId = 1;
let generation = 0;
/** The question being asked now. */
let asking = "";

/** Stands in the history for a turn the model left empty: the providers refuse a history with an empty one. */
const NOTHING_SAID = "(No answer.)";

/** What a question without an answer (error, Stop) leaves in the history, so "try again" still knows what about. */
const unanswered = (q: string): Turn[] => [
  { role: "user", text: q },
  { role: "assistant", text: "(No answer: the request failed or was stopped.)", calls: [], raw: null },
];

/** Something that sends one request; aiCore.chat in the app, a fake in tests. */
export type Send = (provider: AiProvider, baseUrl: string, body: unknown) => Promise<unknown>;

export function clearChat() {
  generation++;
  useChat.setState({ items: [], turns: [], busy: false, with: null });
}

export function stopAsking() {
  generation++;
  useChat.setState((s) => ({ busy: false, turns: s.busy ? [...s.turns, ...unanswered(asking)] : s.turns }));
}

type Prefs = ReturnType<typeof useAiPrefs.getState>;

/** What the provider history was sent under: a change of any part starts a new history. */
function consentKey(p: Prefs): string {
  const share = shareOf(p);
  return JSON.stringify([p.enabled, p.provider, modelOf(p), p.baseUrls?.[p.provider] ?? "", share.params, share.settings, share.messages, share.telemetry, share.mission, share.logs]);
}

// Turning the assistant off, or changing what it may read or where it sends,
// stops a question in progress: nothing more is sent under the old consent.
useAiPrefs.subscribe((p, prev) => {
  if (consentKey(p) !== consentKey(prev) && useChat.getState().busy) stopAsking();
});

/** The active vehicle's parameter docs, so proposals can be checked against them. */
async function loadDocs(): Promise<void> {
  const t = useApp.getState().t;
  try {
    if (t?.firmware === "ardupilot" && !useParamDocs.getState().params) await loadArduPilotDocs(`${t.sysid}:ardupilot`);
    else if (t?.firmware === "px4" && !usePx4Meta.getState().params) await loadPx4Meta();
  } catch {
    // Without docs the tools refuse to propose; they still answer.
  }
}

/**
 * The model loop on its own, for tests: returns the new turns, the answer
 * text, tools used and proposals.
 */
export async function converse(
  provider: AiProvider,
  model: string,
  baseUrl: string,
  history: Turn[],
  question: string,
  ctx: () => AiContext,
  send: Send,
  meta: { language: string; view: string; checkAirspace?: AirspaceCheck; applySetting?: (p: Extract<Proposal, { kind: "setting" }>) => boolean; logs?: LogSource },
  cancelled: () => boolean = () => false,
): Promise<{ turns: Turn[]; text: string; looked: string[]; proposals: Proposal[]; stop: string }> {
  // The changing context rides in front of the question; the system prompt never changes (see prompt.ts).
  let turns: Turn[] = [...history, { role: "user", text: `${contextNote(ctx(), meta.language, meta.view)}\n\n${question}` }];
  const looked: string[] = [];
  const proposals: Proposal[] = [];
  let text = "";
  let stop = "done";
  let retried = false;
  for (let round = 0; round <= MAX_ROUNDS; round++) {
    // Checked before every send, so a cancel also stops further tool results going out.
    if (cancelled()) break;
    const c = ctx();
    const tools = toolsFor(c.share);
    const request = () => send(provider, baseUrl, buildBody(provider, model, systemPrompt(), turns, tools));
    let json: unknown;
    try {
      json = await request();
    } catch (e) {
      // Earlier thinking the provider no longer accepts (e.g. a history from an
      // older MavCraft): send once more without it, and keep the history that way.
      if (retried || !isThinkingBindingError(e)) throw e;
      retried = true;
      turns = withoutThinking(turns);
      if (cancelled()) break;
      json = await request();
    }
    const a = parseAnswer(provider, json);
    if (cancelled()) break;
    // Declined: nothing of it counts, tool calls included. The question leaves the
    // history too, or the model would decline what is asked after it as well.
    if (a.stop === "refusal") return { turns: retried ? withoutThinking(history) : history, text, looked, proposals, stop: a.stop };
    turns.push({ role: "assistant", text: a.raw === null ? NOTHING_SAID : a.text, calls: a.calls, raw: a.raw });
    if (a.text) text = text ? `${text}\n\n${a.text}` : a.text;
    stop = a.stop;
    // Cut off at the length limit: a tool call in it can be half of what the model
    // meant (3 of 150 waypoints), so none runs and the user hears it was cut off.
    if (!a.calls.length || a.stop === "length" || round === MAX_ROUNDS) break;
    const results = [];
    for (const call of a.calls) {
      // Stopped while an earlier one was still reading a log: the rest don't run, so no setting changes after Stop.
      if (cancelled()) {
        results.push({ id: call.id, content: JSON.stringify({ error: "stopped" }), isError: true });
        continue;
      }
      // A tool the model wasn't offered is refused like an unknown one.
      const offered = tools.some((t) => t.name === call.name);
      const r: ToolResult = !offered
        ? { content: { error: `no tool named ${call.name}` }, isError: true }
        : LOG_TOOL_NAMES.has(call.name)
          ? meta.logs
            ? await runLogTool(call.name, call.input, c, meta.logs)
            : { content: { error: "logs can't be read here" }, isError: true }
          : runTool(call.name, call.input, c);
      if (r.proposal?.kind === "mission" && meta.checkAirspace) await withAirspace(r, meta.checkAirspace);
      if (r.proposal?.kind === "setting") applyNow(r, meta.applySetting);
      if (!looked.includes(call.name)) looked.push(call.name);
      if (r.proposal) proposals.push(r.proposal);
      results.push({ id: call.id, content: JSON.stringify(r.content ?? null), isError: r.isError });
    }
    turns.push({ role: "tool", results });
  }
  // A last request for tools that never ran gets an answer, so the next question is valid.
  const last = turns[turns.length - 1];
  if (last.role === "assistant" && last.calls.length) turns.push({ role: "tool", results: last.calls.map((c) => ({ id: c.id, content: JSON.stringify({ error: stop === "length" ? "not run: your answer was cut off at the length limit" : "stopped" }), isError: true })) });
  return { turns, text, looked, proposals, stop };
}

/** Ask the assistant from the UI. */
export async function ask(question: string, send: Send = aiCore.chat as Send): Promise<void> {
  const q = question.trim();
  if (!q || useChat.getState().busy) return;
  const prefs = useAiPrefs.getState();
  const provider = prefs.provider;
  const model = modelOf(prefs);
  const share = shareOf(prefs);
  const key = consentKey(prefs);
  const st = useChat.getState();
  const history = st.with === key ? st.turns : [];
  const gen = ++generation;
  asking = q;
  useChat.setState({
    busy: true,
    with: key,
    turns: history,
    items: [...st.items, { id: nextId++, role: "user", text: q, looked: [], proposals: [] }],
  });
  // Settings changed on the way keep their card (with Undo), even if the answer is stopped or fails.
  const changed: Proposal[] = [];
  const applyHere = (p: Extract<Proposal, { kind: "setting" }>) => {
    const ok = applySetting(p);
    if (ok) changed.push(p);
    return ok;
  };
  const keepChanged = () => {
    if (changed.length) useChat.setState((s) => ({ items: [...s.items, { id: nextId++, role: "assistant", text: "", looked: ["change_setting"], proposals: changed }] }));
  };
  try {
    await loadDocs();
    if (gen !== generation) return;
    const r = await converse(provider, model, prefs.baseUrls?.[provider] ?? "", history, q, () => snapshot(share), send, { language: i18n.language, view: useApp.getState().view, checkAirspace: share.mission ? (items) => checkMissionAirspace(items, true) : undefined, applySetting: applyHere, logs: appLogSource }, () => gen !== generation);
    if (gen !== generation) return keepChanged();
    const item: ChatItem = { id: nextId++, role: "assistant", text: r.text, looked: r.looked, proposals: r.proposals };
    if (r.stop === "refusal") item.error = { key: "ai.err.refusal" };
    else if (r.stop === "length") item.error = { key: "ai.err.length" };
    else if (!r.text && !r.proposals.length) item.error = { key: "ai.err.empty" };
    useChat.setState((s) => ({ busy: false, turns: r.turns, items: [...s.items, item] }));
  } catch (e) {
    if (gen !== generation) return keepChanged();
    useChat.setState((s) => ({ busy: false, turns: [...s.turns, ...unanswered(q)], items: [...s.items, { id: nextId++, role: "assistant", text: "", looked: changed.length ? ["change_setting"] : [], proposals: changed, error: errorOf(e) }] }));
  }
}
