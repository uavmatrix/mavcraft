// Full-access (native) plugins: a plugin's own program that the core starts
// as a child process and serves the host API to over stdin/stdout
// (src-tauri/plugin_native.rs, crates/mavcraft-plugins native_api). This is
// the app's side:
//
// - each program's state, restarts and log for its page, Start and Stop;
// - in the main window only: the program's proposals, checked and turned into
//   cards (parameters and missions as a UI plugin's, pluginProposals.ts; file
//   changes, pluginFiles.ts), its questions about logs and the vehicle's
//   files, and its pop-ups. The core checked the permission already; it is
//   checked again here.
import { create } from "zustand";
import { inTauri } from "./core";
import { invoke } from "./vehicleInvoke";
import { useApp } from "./store";
import { POPOUT } from "./popout";
import { appLogSource, runLogTool } from "./ai/logTools";
import { fileProposal, listFiles, proposeFiles, readFile } from "./pluginFiles";
import { proposeMission, proposeParams, readMission, readParams } from "./pluginProposals";
import { useReview } from "./review";
import { installedOf, isHelper, pluginName, type Permission } from "./plugins";

export type NativeState = "stopped" | "running" | "retrying" | "failed" | "held";
/** Why a program that should run doesn't (src-tauri/plugin_native.rs). */
export type NativeHeld = "off" | "notGranted" | "noProgram" | "unverified" | "realVehicle" | "tampered" | "desktop";

export interface NativeStatus {
  id: string;
  state: NativeState;
  held: NativeHeld | null;
  error: string | null;
  /** Failed runs in a row. */
  attempts: number;
  /** Started again after a failure since the app started. */
  restarts: number;
  retryMs: number | null;
  /** Stopped by the pilot, or it ended by itself: waits for Start. */
  stopped: boolean;
  pid: number | null;
  dropped: number;
  logs: string[];
  /** What the running program set with `status.set`: lines to show, and copy buttons (their text is never shown). */
  info?: { lines: string[]; copy: { label: string; text: string }[] } | null;
}

export const useNative = create<{ status: Record<string, NativeStatus> }>(() => ({ status: {} }));

export function emptyNative(id: string): NativeStatus {
  return { id, state: "stopped", held: null, error: null, attempts: 0, restarts: 0, retryMs: null, stopped: false, pid: null, dropped: 0, logs: [], info: null };
}

function put(st: NativeStatus) {
  useNative.setState((s) => ({ status: { ...s.status, [st.id]: st } }));
}

export async function startProgram(id: string) {
  put(await invoke<NativeStatus>("plugin_native_start", { id }));
}
export async function stopProgram(id: string) {
  put(await invoke<NativeStatus>("plugin_native_stop", { id }));
}

/** A call the core hands the main window (`plugin-native-call`). */
export interface NativeCall {
  plugin: string;
  rid: number;
  method: string;
  params: Record<string, unknown> | null;
}

const PERM: Record<string, Permission> = {
  "params.get": "params.propose",
  "params.propose": "params.propose",
  "mission.get": "mission.propose",
  "mission.propose": "mission.propose",
  "logs.list": "logs.read",
  "logs.read": "logs.read",
  "files.list": "vehicle.files",
  "files.read": "vehicle.files",
  "files.propose": "vehicle.files",
  "files.proposal": "vehicle.files",
};

/** `logs.read`'s `what`: the log tools the assistant has too (ai/logTools.ts). */
const LOG_LOOK: Record<string, string> = {
  summary: "read_log",
  moment: "log_moment",
  values: "log_values",
  fields: "log_fields",
  events: "log_events",
  params: "log_params",
};

/** Look at the flight logs on this computer: the library, or the one open in Log review. No positions. */
async function lookAtLogs(tool: string, input: Record<string, unknown>): Promise<unknown> {
  const r = await runLogTool(tool, input, { share: { logs: true }, reviewLog: useReview.getState().info?.path ?? null }, appLogSource);
  const c = r.content as { error?: unknown };
  if (r.isError) throw new Error(typeof c?.error === "string" ? c.error : "could not read it");
  return c;
}

/** The plugin is a running full-access plugin with `p` agreed. */
function granted(plugin: string, p: Permission): boolean {
  const inst = installedOf(plugin);
  const m = inst?.manifest;
  return !!inst?.runs && !!m && isHelper(m) && m.permissions.includes(p) && inst.acked.includes(p) && inst.acked.includes("system.full");
}

/** Answer a call; proposals get the same checks and cards as a UI plugin's. May return a promise. */
export function handleNativeCall(c: NativeCall): unknown {
  const perm = PERM[c.method];
  if (!perm) throw new Error(`unknown call ${c.method}`);
  if (!granted(c.plugin, perm)) throw new Error(`needs the ${perm} permission`);
  const m = installedOf(c.plugin)!.manifest!;
  const a = c.params && typeof c.params === "object" ? c.params : {};
  switch (c.method) {
    case "params.get":
      return readParams(a.names);
    case "params.propose":
      return proposeParams(c.plugin, pluginName(m), a.values, a.note);
    case "mission.get":
      return readMission();
    case "logs.list":
      return lookAtLogs("list_logs", { query: a.query, kind: a.kind, limit: a.limit });
    case "logs.read": {
      const tool = Object.hasOwn(LOG_LOOK, String(a.what)) ? LOG_LOOK[String(a.what)] : null;
      if (!tool) throw new Error(`what: one of ${Object.keys(LOG_LOOK).join(", ")}`);
      return lookAtLogs(tool, a);
    }
    case "files.list":
      return listFiles(a.vehicle, a.path);
    case "files.read":
      return readFile(a.vehicle, a.path);
    case "files.propose":
      return proposeFiles(c.plugin, pluginName(m), a.vehicle, a.changes, a.note);
    case "files.proposal":
      return fileProposal(c.plugin, a.id);
    default:
      return proposeMission(c.plugin, pluginName(m), a.items, a.note);
  }
}

async function answer(c: NativeCall) {
  let reply: { ok: boolean; value?: unknown; error?: string };
  try {
    reply = { ok: true, value: (await handleNativeCall(c)) ?? null };
  } catch (e) {
    reply = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  await invoke("plugin_native_reply", { plugin: c.plugin, rid: c.rid, ok: reply.ok, value: reply.value ?? null, error: reply.error ?? null }).catch(() => {});
}

/** A pop-up from a program, with its name (the core rate-limited and cut it). */
export function showNativeNotify(n: { plugin: string; level: string; text: string }) {
  if (!granted(n.plugin, "notify")) return;
  const m = installedOf(n.plugin)!.manifest!;
  const level = (["info", "ok", "warn", "error"].includes(n.level) ? n.level : "info") as "info" | "ok" | "warn" | "error";
  const text = String(n.text ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (text) useApp.getState().toast(level, `${pluginName(m)}: ${text}`);
}

let started = false;
/** Follow the programs' state (every window) and answer their calls (main window). */
export function startNative() {
  if (started || !inTauri) return;
  started = true;
  void invoke<NativeStatus[]>("plugin_native_status")
    .then((list) => useNative.setState({ status: Object.fromEntries(list.map((x) => [x.id, x])) }))
    .catch(() => {});
  void import("@tauri-apps/api/event").then(({ listen }) => {
    void listen<NativeStatus>("plugin-native", (e) => put(e.payload));
    if (POPOUT) return;
    void listen<NativeCall>("plugin-native-call", (e) => void answer(e.payload));
    void listen<{ plugin: string; level: string; text: string }>("plugin-native-notify", (e) => showNativeNotify(e.payload));
  });
}
