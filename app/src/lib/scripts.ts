// Lua script manager (Tools > Scripts): the vehicle's scripts folder over
// MAVFTP, an editor buffer per open script, the scripting engine's output
// and errors from STATUSTEXT, and ArduPilot's applet gallery.
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { StatusText, VehicleClass } from "./core";
import type { DirEntry } from "./tools";
import { useApp } from "./store";

export interface ScriptsListing {
  dir: string;
  exists: boolean;
  scripts: DirEntry[];
  other: DirEntry[];
}

export interface Applet {
  file: string;
  size: number;
  title: string;
  summary: string;
  /** "Copter", "Plane", "Rover"; empty = any vehicle. */
  vehicles: string[];
  /** The applet's description (Markdown). */
  doc: string | null;
}

export interface AppletIndex {
  git_ref: string;
  applets: Applet[];
  stale: boolean;
}

export const scripting = {
  list: () => invoke<ScriptsListing>("scripts_list"),
  read: (path: string) => invoke<string>("script_read", { path }),
  save: (dir: string, name: string, text: string) => invoke<string>("script_save", { dir, name, text }),
  upload: (dir: string) => invoke<string[]>("script_upload", { dir }),
  /** Stop and start every script. Callers go through guard({ kind: "scripts" }). */
  restart: () => invoke<void>("scripting_restart"),
  applets: () => invoke<AppletIndex>("applets_list"),
  appletSource: (gitRef: string, file: string) => invoke<string>("applet_source", { gitRef, file }),
  install: (gitRef: string, file: string, dir: string) => invoke<string>("applet_install", { gitRef, file, dir }),
};

// ------------------------------------------------------------------ errors

export interface LuaError {
  /** File name ("mount-poi.lua") when the message names one. */
  script: string | null;
  line: number | null;
  message: string;
}

const ENGINE_INFO = ["State memory usage", "Time: ", "Running ", "No scripts to run", "restarted"];

/** Text from the scripting engine itself rather than a script's own gcs:send_text. */
export function isEngineMessage(text: string): boolean {
  return text.startsWith("Lua: ") || text.startsWith("Scripting: ") || text.startsWith("AP_Scripting");
}

/**
 * A scripting error from its STATUSTEXT ("Lua: /APM/scripts/x.lua:42: attempt to
 * index a nil value"), or null for anything else. ArduPilot cuts STATUSTEXT at 50
 * characters, so the message may end early. Mirrors mavcraft_core::scripting::parse_error.
 */
export function parseLuaError(text: string): LuaError | null {
  if (!text.startsWith("Lua: ")) return null;
  let rest = text.slice(5);
  if (ENGINE_INFO.some((p) => rest.startsWith(p))) return null;
  if (rest.startsWith("Error: ")) rest = rest.slice(7);
  const at = rest.indexOf(".lua");
  if (at < 0) return { script: null, line: null, message: rest.trim() };
  const head = rest.slice(0, at);
  const start = Math.max(head.lastIndexOf("/"), head.lastIndexOf(" ")) + 1;
  const token = head.lastIndexOf(" ") + 1;
  const prefix = rest.slice(0, token).trim();
  let tail = rest.slice(at + 4);
  let line: number | null = null;
  const m = /^:(\d+):?/.exec(tail);
  if (m) {
    line = Number(m[1]);
    tail = tail.slice(m[0].length);
  } else if (tail.startsWith(":")) tail = tail.slice(1);
  tail = tail.trim();
  const message = !prefix || prefix.endsWith(".") ? tail : tail ? `${prefix} ${tail}` : prefix;
  const stem = head.slice(start);
  return { script: stem ? `${stem}.lua` : null, line, message };
}

/** Engine chatter that isn't a problem (restarted, stopped, memory reports). */
export function isEngineInfo(text: string): boolean {
  return text === "Scripting: restarted" || text === "Scripting: stopped" || (text.startsWith("Lua: ") && parseLuaError(text) === null);
}

/** True when a scripting restart (by us, a reboot or SCR_ENABLE) shows in the output. */
export function isRestart(text: string): boolean {
  return text === "Scripting: restarted";
}

// ------------------------------------------------------------------ console

export interface ConsoleLine {
  id: number;
  /** Local time it arrived (ms), or null for lines that were there before the page opened. */
  at: number | null;
  severity: number;
  text: string;
  error: LuaError | null;
}

export type ScriptStatus = "ok" | "error" | "pending" | "off";

/**
 * Each script's state from the output: "error" when the engine reported an
 * error for it since the last restart, "pending" when it changed after that
 * restart (so the vehicle still runs the old one), "off" when scripting is
 * disabled, else "ok". ArduPilot doesn't report per-script health otherwise.
 */
export function scriptStatus(name: string, lines: ConsoleLine[], changed: ReadonlySet<string>, enabled: boolean): ScriptStatus {
  if (!enabled) return "off";
  if (changed.has(name)) return "pending";
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (isRestart(l.text)) break;
    if (l.error?.script === name) return "error";
  }
  return "ok";
}

/** The newest error for a script since the last restart. */
export function lastError(name: string, lines: ConsoleLine[]): ConsoleLine | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (isRestart(l.text)) return null;
    if (l.error?.script === name) return l;
  }
  return null;
}

/** Lines a script probably sent: errors naming it, and text starting with its name in words. */
export function linesForScript(name: string, lines: ConsoleLine[]): ConsoleLine[] {
  const stem = name.replace(/\.lua$/, "").toLowerCase();
  const words = stem.replace(/[_-]+/g, " ");
  return lines.filter((l) => {
    if (l.error) return l.error.script === name;
    const t = l.text.toLowerCase();
    return t.startsWith(stem) || t.startsWith(words) || isRestart(l.text);
  });
}

// ------------------------------------------------------------------ editor

export interface Buffer {
  path: string;
  name: string;
  text: string;
  /** The text as on the vehicle; `text !== saved` means unsaved edits. */
  saved: string;
  /** A new script that isn't on the vehicle yet. */
  isNew?: boolean;
}

/** A starting point for a new script: the usual update loop. */
export function newScriptTemplate(name: string): string {
  const label = name.replace(/\.lua$/, "");
  return `-- ${label}: what this script does.
-- Runs every second while scripting is enabled (SCR_ENABLE = 1).

local function update()
  -- gcs:send_text(6, "${label}: hello")
  return update, 1000
end

gcs:send_text(6, "${label}: started")
return update, 1000
`;
}

/** A file name for a new script: ".lua" added, spaces to underscores. */
export function scriptName(input: string): string | null {
  let n = input.trim().replace(/\s+/g, "_");
  if (!n) return null;
  if (!n.toLowerCase().endsWith(".lua")) n += ".lua";
  if (/[/\\]/.test(n) || n.startsWith(".") || n.length > 64) return null;
  return n;
}

// ------------------------------------------------------------------ applets

/** ArduPilot vehicle names as the applet index uses them. */
export function appletVehicle(c: VehicleClass | null | undefined): string | null {
  switch (c) {
    case "copter":
      return "Copter";
    case "plane":
      return "Plane";
    case "rover":
    case "boat":
      return "Rover";
    default:
      return null;
  }
}

/** Applets matching a search and (optionally) a vehicle; applets for any vehicle always match it. */
export function filterApplets(list: Applet[], query: string, vehicle: string | null): Applet[] {
  const q = query.trim().toLowerCase();
  return list.filter((a) => {
    if (vehicle && a.vehicles.length && !a.vehicles.includes(vehicle)) return false;
    if (!q) return true;
    return a.title.toLowerCase().includes(q) || a.file.toLowerCase().includes(q) || a.summary.toLowerCase().includes(q);
  });
}

/** The ArduPilot source page for an applet. */
export function appletPage(gitRef: string, file: string): string {
  return `https://github.com/ArduPilot/ardupilot/blob/${encodeURIComponent(gitRef)}/libraries/AP_Scripting/applets/${encodeURIComponent(file)}`;
}

// ------------------------------------------------------------------ store

export type Tab = "vehicle" | "applets";
export type ConsoleFilter = "all" | "script" | "errors";

interface ScriptsState {
  tab: Tab;
  listing: ScriptsListing | null;
  loading: boolean;
  error: string | null;
  open: string | null;
  buffers: Record<string, Buffer>;
  lines: ConsoleLine[];
  filter: ConsoleFilter;
  /** Scripts saved, added or removed since the last restart. */
  changed: Set<string>;
  busy: "save" | "restart" | "upload" | "install" | null;
  applets: AppletIndex | null;
  appletsLoading: boolean;
  appletsError: string | null;
  applet: string | null;
  query: string;
  /** Show every applet, not only the ones for this vehicle. */
  allVehicles: boolean;
  settingsOpen: boolean;
  set: (p: Partial<ScriptsState>) => void;
}

export const useScripts = create<ScriptsState>((set) => ({
  tab: "vehicle",
  listing: null,
  loading: false,
  error: null,
  open: null,
  buffers: {},
  lines: [],
  filter: "all",
  changed: new Set(),
  busy: null,
  applets: null,
  appletsLoading: false,
  appletsError: null,
  applet: null,
  query: "",
  allVehicles: false,
  settingsOpen: false,
  set: (p) => set(p),
}));

const MAX_LINES = 500;
let nextId = 1;
let watching = false;
const seen = new WeakSet<StatusText>();

function toLine(m: StatusText, at: number | null): ConsoleLine {
  return { id: nextId++, at, severity: m.severity, text: m.text, error: parseLuaError(m.text) };
}

/** Feed new STATUSTEXT into the console. Safe to call more than once. */
export function watchConsole() {
  if (watching) return;
  watching = true;
  const take = (msgs: StatusText[], at: number | null) => {
    const fresh = msgs.filter((m) => !seen.has(m));
    if (!fresh.length) return;
    fresh.forEach((m) => seen.add(m));
    const s = useScripts.getState();
    const lines = [...s.lines, ...fresh.map((m) => toLine(m, at))].slice(-MAX_LINES);
    const restarted = fresh.some((m) => isRestart(m.text));
    s.set(restarted ? { lines, changed: new Set() } : { lines });
  };
  take(useApp.getState().messages, null);
  useApp.subscribe((s, prev) => {
    if (s.messages !== prev.messages) take(s.messages, Date.now());
  });
}

/** Mark a script as changed on the vehicle since the last restart. */
export function markChanged(name: string) {
  const s = useScripts.getState();
  const changed = new Set(s.changed);
  changed.add(name);
  s.set({ changed });
}
