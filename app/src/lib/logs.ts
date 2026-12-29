// Telemetry log, operator log, replay and export: the UI side. The replay
// clock lives in the core; this keeps a copy for the timeline and moves the
// playhead between core updates.
import { Channel } from "@tauri-apps/api/core";
import { invoke } from "./vehicleInvoke";
import { create } from "zustand";
import i18n from "../i18n";
import { onCoreEvent, type CoreError } from "./core";
import { ask, guardLinkChange } from "./safety";
import { errorText } from "./actions";
import { dropLinksForReplay, keepLinksForReplay, reopenAfterReplay, useSavedFleets } from "./savedFleets";
import { live, useApp } from "./store";
import type { TrailPoint } from "./trailLine";
import { libraryApi, refreshLibrary, type LibraryFile } from "./logLibrary";
import { formatBytes } from "./tabState";
import { isolate } from "./bidi";
import { locale } from "./locale";

export type OpKind =
  | { kind: "link"; url: string; open: boolean }
  | { kind: "command"; command: string; params: (number | null)[]; result: string }
  | { kind: "mode"; from: string; to: string }
  | { kind: "armed"; armed: boolean }
  | { kind: "param"; name: string; old: number | null; new: number; ok: boolean }
  | { kind: "mission"; op: string; count: number; ok: boolean }
  | { kind: "bookmark"; label: string }
  | { kind: "checklist"; profile: string; passed: number; total: number; failed: string[]; complete: boolean }
  | { kind: "joystick"; on: boolean; reason: string };

export type OpEntry = { t_us: number } & OpKind;

export interface LogStatus {
  enabled: boolean;
  dir: string | null;
  path: string | null;
  bytes: number;
  start_us: number;
  /** Why the last log could not be started or written. */
  error: string | null;
  /** Space left in the log folder, bytes. */
  free_bytes: number | null;
}

export interface LogFile {
  path: string;
  name: string;
  size: number;
  start_us: number;
  end_us: number;
  bookmarks: number;
}

export interface ModeSpan {
  t_us: number;
  mode: string;
  armed: boolean;
}

export interface ReplayInfo {
  path: string;
  name: string;
  start_us: number;
  end_us: number;
  frames: number;
  sysid: number;
  modes: ModeSpan[];
  messages: { t_us: number; severity: number; text: string }[];
  ops: OpEntry[];
  /** [seconds from start, lat, lon] */
  track: [number, number, number][];
}

export interface Recording {
  path: string;
  start_us: number;
  duration_us: number;
}

export interface ReplayState {
  playing: boolean;
  speed: number;
  pos_us: number;
  start_us: number;
  end_us: number;
}

export type ExportFormat = "csv" | "messagesCsv" | "kml" | "gpx";

export const SPEEDS = [0.25, 0.5, 1, 2, 4, 8, 20];

type LogEvent =
  | { type: "logStarted"; path: string }
  | ({ type: "opLogged" } & OpEntry)
  | ({ type: "replay" } & ReplayState)
  | { type: "replaySeeked"; pos_us: number }
  | { type: "linkOpened"; url: string }
  | { type: "linkClosed"; url?: string };

export const logsApi = {
  status: () => invoke<LogStatus>("logs_status"),
  configure: (s: LogSettings) =>
    invoke<LogStatus>("logs_configure", {
      enabled: s.enabled,
      dir: s.dir,
      afterFlight: s.afterFlight,
      keepUnarmed: s.keepUnarmed,
      csv: s.csv,
      maxAgeDays: s.maxAgeDays,
      maxTotalMb: s.maxTotalGB * 1024,
    }),
  list: () => invoke<LogFile[]>("logs_list"),
  pickDir: () => invoke<string | null>("logs_pick_dir"),
  /** What the age and size limits would delete at once in `dir`. */
  limitPreview: (dir: string, s: Pick<LogSettings, "maxAgeDays" | "maxTotalGB">) =>
    invoke<{ count: number; bytes: number }>("logs_limit_preview", { dir, maxAgeDays: s.maxAgeDays, maxTotalMb: s.maxTotalGB * 1024 }),
  openFolder: (path?: string) => invoke<void>("logs_open_folder", { path }),
  opLog: () => invoke<OpEntry[]>("op_log"),
  bookmark: (label?: string) => invoke<OpEntry>("log_bookmark", { label }),
  open: (path?: string) => invoke<{ info: ReplayInfo; recordings: Recording[] } | null>("replay_open", { path }),
  info: () => invoke<{ info: ReplayInfo; recordings: Recording[] } | null>("replay_info"),
  control: (c: { play?: boolean; speed?: number; seekUs?: number }) => invoke<ReplayState>("replay_control", c),
  export: (path: string, format: ExportFormat) => invoke<boolean>("log_export", { path, format }),
  videoStop: (id: number) => invoke<void>("replay_video_stop", { id }),
  videoOffset: (id: number, offsetMs: number) => invoke<void>("replay_video_offset", { id, offsetMs }),
};

export function replayVideoStart(path: string, startUs: number, onMessage: (buf: ArrayBuffer) => void) {
  const ch = new Channel<ArrayBuffer | number[]>();
  ch.onmessage = (m) => onMessage(m instanceof ArrayBuffer ? m : new Uint8Array(m).buffer);
  return invoke<number>("replay_video_start", { path, startUs, channel: ch });
}

interface LogStore {
  status: LogStatus | null;
  /** Operator log of the live link (newest last). */
  ops: OpEntry[];
  replay: ReplayInfo | null;
  recordings: Recording[];
  state: ReplayState | null;
  /** performance.now() when `state` arrived, to move the playhead in between. */
  stateAt: number;
  /** Video sync nudge per recording, ms. */
  offsets: Record<string, number>;
  set: (p: Partial<LogStore>) => void;
}

export const useLogs = create<LogStore>((set) => ({
  status: null,
  ops: [],
  replay: null,
  recordings: [],
  state: null,
  stateAt: 0,
  offsets: {},
  set: (p) => set(p),
}));

/** Replay position now, moved on from the last core update while playing. */
export function replayPos(): number {
  const { state, stateAt } = useLogs.getState();
  if (!state) return 0;
  if (!state.playing) return state.pos_us;
  return Math.min(state.end_us, state.pos_us + (performance.now() - stateAt) * 1000 * state.speed);
}

// ---------------------------------------------------------------- settings

/** When telemetry is recorded: every session, only sessions where the vehicle armed, or never. */
export type RecordMode = "always" | "armed" | "off";

export interface LogSettings {
  enabled: boolean;
  dir: string | null;
  /** Finish the log at each disarm, so each flight is its own file. */
  afterFlight: boolean;
  /** Keep logs of sessions where the vehicle never armed. */
  keepUnarmed: boolean;
  /** Also write a CSV of the telemetry next to each .tlog. */
  csv: boolean;
  /** Delete telemetry logs older than this many days; 0 keeps them. */
  maxAgeDays: number;
  /** Delete the oldest telemetry logs once they take more than this many GB; 0 is no limit. */
  maxTotalGB: number;
}

const LOG_DEFAULTS: LogSettings = { enabled: true, dir: null, afterFlight: true, keepUnarmed: true, csv: false, maxAgeDays: 0, maxTotalGB: 0 };
/** The recording settings that Reset to defaults puts back: all but the folder. */
export const LOG_CHOICES: Partial<LogSettings> = (({ dir: _dir, ...rest }) => rest)(LOG_DEFAULTS);

export function logSettings(): LogSettings {
  try {
    const raw = localStorage.getItem("mavcraft.logs");
    if (raw) {
      const saved = JSON.parse(raw) as Partial<LogSettings> & { v?: number };
      // Before the recording choice existed, sessions that never armed were
      // deleted by default, so bench sessions left no log at all. Settings
      // saved then record everything from now on; turning it off stays off.
      if (!saved.v) saved.keepUnarmed = true;
      return { ...LOG_DEFAULTS, ...saved };
    }
  } catch {
    /* storage unavailable */
  }
  return LOG_DEFAULTS;
}

/** The recording choice the settings amount to. */
export function recordMode(s: Pick<LogSettings, "enabled" | "keepUnarmed">): RecordMode {
  return !s.enabled ? "off" : s.keepUnarmed ? "always" : "armed";
}

/** Settings for a recording choice. */
export function forRecordMode(m: RecordMode): Pick<LogSettings, "enabled" | "keepUnarmed"> {
  return m === "off" ? { enabled: false, keepUnarmed: logSettings().keepUnarmed } : { enabled: true, keepUnarmed: m === "always" };
}

export const MAX_AGE_CHOICES = [0, 7, 30, 90, 365];
/** GB; 0 is off. */
export const SIZE_CHOICES = [0, 5, 10, 20, 50];

/** Set the age or size limit, asking first when it deletes logs right away. */
export async function setLogLimit(p: { maxAgeDays: number } | { maxTotalGB: number }) {
  const limit = "maxAgeDays" in p ? { days: p.maxAgeDays } : { gb: p.maxTotalGB };
  if (limit.days || limit.gb) {
    let files: LibraryFile[];
    try {
      files = await libraryApi.list();
    } catch (e) {
      // Without the list there is nothing to ask about, so the limit isn't set.
      return useApp.getState().toast("error", errorText(e as CoreError));
    }
    const { limitWouldDelete, totalBytes } = await import("./logSelection");
    const st = useLogs.getState().status;
    // The core clears only the folder it records to.
    const here = files.filter((f) => !st?.dir || f.path.startsWith(st.dir));
    const gone = limitWouldDelete(here, limit, st?.path ?? null);
    if (gone.length && !(await ask({ key: "logLimit", vars: { count: gone.length, size: formatBytes(totalBytes(gone)) }, danger: true }))) return;
  }
  await configureLogging(p);
}

/**
 * Record to another folder. The core clears the folder it records to, so with
 * an age or size limit set this asks first when logs already in the new
 * folder would go. False when the folder was not changed.
 */
export async function changeLogFolder(dir: string): Promise<boolean> {
  const s = logSettings();
  if (s.maxAgeDays || s.maxTotalGB) {
    let gone: { count: number; bytes: number };
    try {
      gone = await logsApi.limitPreview(dir, s);
    } catch (e) {
      // Without knowing what would go there is nothing to ask about, so the folder stays.
      useApp.getState().toast("error", errorText(e as CoreError));
      return false;
    }
    if (gone.count && !(await ask({ key: "logFolder", vars: { count: gone.count, size: formatBytes(gone.bytes) }, danger: true }))) return false;
  }
  await configureLogging({ dir });
  // Logs over a limit went with the change: the list is the new folder's now.
  void refreshLibrary();
  return true;
}

export async function configureLogging(p: Partial<LogSettings>) {
  const s = { ...logSettings(), ...p, v: 2 };
  try {
    localStorage.setItem("mavcraft.logs", JSON.stringify(s));
  } catch {
    /* ignore */
  }
  const status = await logsApi.configure(s);
  useLogs.getState().set({ status });
  // A shorter "delete old logs" or a size limit deletes them right away: drop them from the list now.
  if (p.maxAgeDays || p.maxTotalGB) void refreshLibrary();
}

// ---------------------------------------------------------------- bridge

let started = false;

/** Apply saved settings and follow log and replay events. Main window only. */
export async function startLogsBridge() {
  if (started) return;
  started = true;
  await configureLogging(logSettings()).catch(() => {});
  await onCoreEvent((e) => void onEvent(e as unknown as LogEvent));
  const ops = await logsApi.opLog().catch(() => []);
  const r = await logsApi.info().catch(() => null);
  if (r) enterReplay(r.info, r.recordings);
  else {
    useLogs.getState().set({ ops });
    // The app closed during a replay last time: startup reopens "last time" itself.
    dropLinksForReplay();
  }
  // Keep the status fresh so a write failure or a filling disk shows on the Logs tab.
  setInterval(() => {
    if (useLogs.getState().replay) return;
    void logsApi
      .status()
      .then((status) => useLogs.getState().set({ status }))
      .catch(() => {});
  }, 10_000);
}

let clockStarted = false;

/**
 * For windows without the main window's bridge (pop-outs): keep just the
 * replay position (`useLogs.state`), so a clock there (the HUD's) can show
 * the log's time of day. Safe to call more than once and in the main window.
 */
export async function startReplayClock() {
  if (started || clockStarted) return;
  clockStarted = true;
  await onCoreEvent((ev) => {
    const e = ev as unknown as LogEvent;
    const s = useLogs.getState();
    if (e.type === "replay") {
      const { type: _t, ...state } = e;
      s.set({ state, stateAt: performance.now() });
    } else if ((e.type === "linkClosed" && e.url?.startsWith("replay:")) || (e.type === "linkOpened" && !e.url.startsWith("replay:"))) {
      if (!started) s.set({ state: null });
    }
  });
  const r = await logsApi.info().catch(() => null);
  if (r && !useLogs.getState().state) {
    const state = await logsApi.control({}).catch(() => null);
    if (state) useLogs.getState().set({ state, stateAt: performance.now() });
  }
}

async function onEvent(e: LogEvent) {
  const s = useLogs.getState();
  switch (e.type) {
    case "logStarted":
      s.set({ status: await logsApi.status(), ops: await logsApi.opLog() });
      break;
    case "opLogged": {
      const { type: _t, ...entry } = e;
      if (s.replay) {
        const ops = [...s.replay.ops, entry].sort((a, b) => a.t_us - b.t_us);
        s.set({ replay: { ...s.replay, ops } });
      } else {
        s.set({ ops: [...s.ops.slice(-499), entry] });
      }
      break;
    }
    case "replay": {
      const { type: _t, ...state } = e;
      s.set({ state, stateAt: performance.now() });
      break;
    }
    case "replaySeeked":
      await afterSeek(e.pos_us);
      break;
    case "linkOpened":
      if (!e.url.startsWith("replay:") && s.replay) leaveReplay();
      if (!e.url.startsWith("replay:")) s.set({ ops: [] });
      break;
    case "linkClosed":
      if (s.replay || e.url?.startsWith("replay:")) {
        if (s.replay) leaveReplay();
        // The live links were only paused for the replay: bring them back.
        void reopenAfterReplay();
      }
      s.set({ status: await logsApi.status().catch(() => s.status) });
      break;
  }
}

function enterReplay(info: ReplayInfo, recordings: Recording[]) {
  live.ghost = info.track.map(([, lat, lon]) => [lat, lon]);
  useLogs.getState().set({ replay: info, recordings, state: null });
  void logsApi.control({}).then((state) => useLogs.getState().set({ state, stateAt: performance.now() }));
}

function leaveReplay() {
  live.ghost = [];
  useLogs.getState().set({ replay: null, recordings: [], state: null });
}

/** After a jump the core rebuilt the vehicle: refresh what the stores keep. */
async function afterSeek(posUs: number) {
  const r = useLogs.getState().replay;
  if (r) {
    const sec = (posUs - r.start_us) / 1e6;
    live.trail = r.track.filter((p) => p[0] <= sec).map(([, lat, lon]): TrailPoint => [lat, lon]);
    live.trailRev++;
  }
  const { core } = await import("./core");
  const app = useApp.getState();
  const [messages, ps] = await Promise.all([core.statusMessages(), core.params()]);
  app.set({ messages, params: Object.fromEntries(ps.map((p) => [p.name, p])) });
}

// ---------------------------------------------------------------- actions

function fail(e: unknown) {
  useApp.getState().toast("error", errorText(e as CoreError));
}

export async function openReplay(path?: string) {
  const replaying = !!useLogs.getState().replay;
  // Replay takes over the link: never drop an armed vehicle without asking.
  if (!replaying && !(await guardLinkChange(() => {}))) return;
  // The live links pause while the log plays and come back when it closes.
  if (!replaying) await keepLinksForReplay();
  try {
    const r = await logsApi.open(path);
    if (!r) {
      if (!replaying) dropLinksForReplay();
      return;
    }
    enterReplay(r.info, r.recordings);
    useApp.getState().set({ view: "fly" });
    const kept = useSavedFleets.getState().beforeReplay.length;
    if (!replaying && kept) useApp.getState().toast("info", i18n.t("fleets.pausedForReplay", { count: kept }));
    // Show the start of the flight right away.
    await logsApi.control({ seekUs: r.info.start_us });
  } catch (e) {
    fail(e);
    // A log that can't be read leaves the links as they were; if they were
    // closed anyway, bring them back.
    if (!replaying) void reopenAfterReplay(0);
  }
}

/** Stop the replay; the links that were live before it open again. */
export async function closeReplay() {
  const { core } = await import("./core");
  await core.disconnect().catch(fail);
}

export async function replayControl(c: { play?: boolean; speed?: number; seekUs?: number }) {
  try {
    const state = await logsApi.control(c);
    useLogs.getState().set({ state, stateAt: performance.now() });
  } catch (e) {
    fail(e);
  }
}

export function togglePlay() {
  const st = useLogs.getState().state;
  if (st) void replayControl({ play: !st.playing });
}

export function seekBy(sec: number) {
  const st = useLogs.getState().state;
  if (!st) return;
  const t = Math.max(st.start_us, Math.min(st.end_us, replayPos() + sec * 1e6));
  void replayControl({ seekUs: Math.round(t) });
}

export function stepSpeed(dir: 1 | -1) {
  const st = useLogs.getState().state;
  if (!st) return;
  const i = SPEEDS.findIndex((s) => s >= st.speed - 1e-6);
  const next = SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, (i < 0 ? 2 : i) + dir))];
  void replayControl({ speed: next });
}

/** Jump to the previous or next bookmark. */
export function jumpBookmark(dir: 1 | -1) {
  const r = useLogs.getState().replay;
  if (!r) return;
  const pos = replayPos();
  const marks = r.ops.filter((o) => o.kind === "bookmark").map((o) => o.t_us);
  const t = dir > 0 ? marks.find((m) => m > pos + 250_000) : [...marks].reverse().find((m) => m < pos - 1_000_000);
  if (t !== undefined) void replayControl({ seekUs: t });
}

export async function addBookmark() {
  try {
    const e = await logsApi.bookmark();
    useApp.getState().toast("ok", i18n.t("logs.bookmarked", { time: fmtClock(e.t_us) }));
  } catch (e) {
    const err = e as CoreError;
    useApp.getState().toast("warn", err?.code === "not_connected" ? i18n.t("logs.bookmarkNoLog") : errorText(err));
  }
}

export async function exportLog(path: string, format: ExportFormat) {
  try {
    if (await logsApi.export(path, format)) useApp.getState().toast("ok", i18n.t("logs.exported"));
  } catch (e) {
    fail(e);
  }
}

// ---------------------------------------------------------------- formatting

/** 75.4 s → "1:15", 3725 s → "1:02:05". */
export function fmtDur(us: number, tenths = false): string {
  const total = Math.max(0, us / 1e6);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const ss = String(s).padStart(2, "0");
  const frac = tenths ? `.${Math.floor((total * 10) % 10)}` : "";
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}${frac}` : `${m}:${ss}${frac}`;
}

/** Local wall-clock time of a log timestamp. */
export function fmtClock(us: number): string {
  return new Date(us / 1000).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function fmtDate(us: number): string {
  return new Date(us / 1000).toLocaleString(locale(), {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function fmtSize(bytes: number): string {
  if (bytes < 1024) return isolate(`${bytes} B`);
  if (bytes < 1024 * 1024) return isolate(`${(bytes / 1024).toFixed(0)} KB`);
  return isolate(`${(bytes / 1024 / 1024).toFixed(1)} MB`);
}

const num = (v: number | null) => (v === null ? "—" : Number.isInteger(v) ? String(v) : v.toPrecision(6).replace(/\.?0+$/, ""));

/** One line for an operator log entry. */
export function opText(e: OpEntry): string {
  const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });
  switch (e.kind) {
    case "link":
      return t(e.open ? "logs.op.linkOpen" : "logs.op.linkClose", { url: e.url });
    case "command":
      return t("logs.op.command", { command: e.command, result: t(`logs.result.${e.result}`, { defaultValue: e.result }) });
    case "mode":
      return e.from ? t("logs.op.mode", { from: e.from, to: e.to }) : t("logs.op.modeFirst", { to: e.to });
    case "armed":
      return t(e.armed ? "logs.op.armed" : "logs.op.disarmed");
    case "param":
      return t(e.ok ? "logs.op.param" : "logs.op.paramFailed", { name: e.name, old: num(e.old), new: num(e.new) });
    case "mission":
      return t(e.ok ? "logs.op.mission" : "logs.op.missionFailed", { op: t(`logs.missionOp.${e.op}`, { defaultValue: e.op }), count: e.count });
    case "bookmark":
      return e.label ? t("logs.op.bookmarkLabel", { label: e.label }) : t("logs.op.bookmark");
    case "checklist":
      return e.complete
        ? t("logs.op.checklistComplete", { profile: t(`preflight.profile.${e.profile}`, { defaultValue: e.profile }), total: e.total })
        : t("logs.op.checklistOpen", { count: e.failed.length, items: e.failed.join(", ") });
    case "joystick":
      return e.on ? t("logs.op.joystickOn") : t("logs.op.joystickOff", { reason: t(`joystick.stopped.${e.reason}`, { defaultValue: e.reason }) });
  }
}

/** A steady colour per flight mode for the timeline. */
export function modeColor(mode: string): string {
  const fixed: Record<string, number> = { AUTO: 47.6, MISSION: 47.6, RTL: 25, LAND: 300, GUIDED: 200, LOITER: 150, POSCTL: 150, HOLD: 150 };
  let hue = fixed[mode.toUpperCase()];
  if (hue === undefined) {
    let h = 0;
    for (const c of mode) h = (h * 31 + c.charCodeAt(0)) % 360;
    hue = h;
  }
  return `oklch(0.42 0.09 ${hue})`;
}
