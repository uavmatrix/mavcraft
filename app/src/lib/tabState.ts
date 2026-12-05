// State shown on the drawer tab icons: a tab turns amber on a warning and red on
// an error, with a small badge, so a problem is visible without opening the drawer.
import type { Telemetry } from "./core";
import type { DrawerId } from "./store";
import { batteryLevel, type AlertPrefs } from "./alerts";

export type TabLevel = "ok" | "warn" | "error";
/** Level plus the i18n key (under `drawer.state.`) that says why. */
export interface TabState {
  level: TabLevel;
  reason: string;
}
export type TabStates = Partial<Record<DrawerId, TabState>>;

export interface TabInputs {
  connected: boolean;
  vehicleLost: boolean;
  t: Pick<Telemetry, "armed" | "link_loss_pct" | "battery_remaining" | "battery_voltage" | "sensors_present" | "sensors_enabled" | "sensors_health"> | null;
  /** Preflight checklist complete; null when it does not apply (no vehicle, or armed). */
  preflightDone: boolean | null;
  crashed: boolean;
  /** Main video status code (see VideoView) and whether the last recording failed. */
  video: { state: string; recordFailed: boolean };
  /** Telemetry logging; null before the first status arrives. */
  logs: { enabled: boolean; error: string | null; freeBytes: number | null } | null;
  alertPrefs: Pick<AlertPrefs, "battLowPct" | "battCritPct" | "battLowV" | "battCritV">;
}

/** Packet loss above these percentages turns the Connections tab amber or red. */
export const LOSS_WARN = 5;
export const LOSS_ERROR = 25;

/** Free space in the log folder below these turns the Logs tab amber or red. */
export const DISK_WARN = 2 * 1024 ** 3;
export const DISK_ERROR = 500 * 1024 ** 2;
const VIDEO_ERRORS = new Set(["video.error", "video.decodeError", "video.mjpegError"]);

export function tabStates(i: TabInputs): TabStates {
  const s: TabStates = {};
  const t = i.t;

  if (!i.connected) s.link = { level: "warn", reason: "notConnected" };
  else if (i.vehicleLost) s.link = { level: "error", reason: "linkLost" };
  else if (t && t.link_loss_pct >= LOSS_ERROR) s.link = { level: "error", reason: "linkLossy" };
  else if (t && t.link_loss_pct >= LOSS_WARN) s.link = { level: "warn", reason: "linkLossy" };

  if (i.preflightDone !== null) s.preflight = i.preflightDone ? { level: "ok", reason: "preflightDone" } : { level: "warn", reason: "preflightTodo" };

  if (t && !i.vehicleLost) {
    // A sensor that is present and enabled but reports unhealthy (SYS_STATUS).
    const failing = t.sensors_present & t.sensors_enabled & ~t.sensors_health;
    if (failing) s.safety = { level: "error", reason: "sensorFault" };
    const batt = batteryLevel(t, i.alertPrefs);
    if (batt === "crit") s.alerts = { level: "error", reason: "battCrit" };
    else if (batt === "warn") s.alerts = { level: "warn", reason: "battLow" };
  }

  if (VIDEO_ERRORS.has(i.video.state)) s.video = { level: "error", reason: "videoError" };
  else if (i.video.recordFailed) s.video = { level: "error", reason: "recordFailed" };
  else if (i.video.state === "video.stalled") s.video = { level: "warn", reason: "videoStalled" };

  const l = i.logs;
  if (l?.error) s.logs = { level: "error", reason: "logError" };
  else if (l?.enabled && l.freeBytes !== null && l.freeBytes < DISK_ERROR) s.logs = { level: "error", reason: "diskFull" };
  else if (l?.enabled && l.freeBytes !== null && l.freeBytes < DISK_WARN) s.logs = { level: "warn", reason: "diskLow" };

  if (i.crashed) s.help = { level: "error", reason: "crash" };
  return s;
}

/** Packs the states into a string, so a zustand selector only re-renders the tabs when one changes. */
export const packStates = (s: TabStates): string =>
  Object.entries(s)
    .map(([id, v]) => `${id}:${v!.level}:${v!.reason}`)
    .join(",");

export function unpackStates(packed: string): TabStates {
  const s: TabStates = {};
  if (!packed) return s;
  for (const part of packed.split(",")) {
    const [id, level, reason] = part.split(":");
    s[id as DrawerId] = { level: level as TabLevel, reason };
  }
  return s;
}
