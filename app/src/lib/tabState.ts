// State shown on the drawer tab icons: a tab turns amber on a warning and red on
// an error, with a small badge, so a problem is visible without opening the drawer.
// Each state carries the issues behind it, which the drawer lists at its top.
import type { Telemetry } from "./core";
import type { DrawerId } from "./store";
import { batteryLevel, type AlertPrefs } from "./alerts";
import { isolate } from "./bidi";

export type TabLevel = "ok" | "warn" | "error";
/** One cause: its level, an i18n key under `drawer.state.` and the values it needs. */
export interface TabIssue {
  level: TabLevel;
  key: string;
  vars?: Record<string, string | number>;
  /** The vehicle it is about, when several are connected. */
  who?: string;
}
/** The tab's level is its worst issue; issues are sorted worst first. */
export interface TabState {
  level: TabLevel;
  issues: TabIssue[];
}
export type TabStates = Partial<Record<DrawerId, TabState>>;

export interface TabInputs {
  connected: boolean;
  vehicleLost: boolean;
  /** The active vehicle's name when several vehicles or links are open: `t` and what follows from it is about that one. */
  who?: string | null;
  /** The other vehicles' links: each one's warnings are listed under its own name. */
  others?: OtherLink[];
  t: Pick<Telemetry, "armed" | "link_loss_pct" | "battery_remaining" | "battery_voltage" | "sensors_present" | "sensors_enabled" | "sensors_health"> | null;
  /** Preflight checklist; null when it does not apply (no vehicle, or armed). */
  preflight: { complete: boolean; failing: string[] } | null;
  /** Newest recent PreArm message from the vehicle, if any. */
  prearmText: string | null;
  crashed: boolean;
  /** Main video status code (see VideoView), its detail, and whether the last recording failed. */
  video: { state: string; detail: string | null; recordFailed: boolean };
  /** Telemetry logging; null before the first status arrives. */
  logs: { enabled: boolean; error: string | null; freeBytes: number | null } | null;
  alertPrefs: Pick<AlertPrefs, "battLowPct" | "battCritPct" | "battLowV" | "battCritV">;
}

/** Packet loss above these percentages turns the Connections tab amber or red. */
export const LOSS_WARN = 5;
export const LOSS_ERROR = 25;

/** How a vehicle that isn't the active one is heard. */
export interface OtherLink {
  name: string;
  lost: boolean;
  loss: number;
}

/** What is wrong with the link to one vehicle: lost, or packets missing. */
export function linkIssue(lost: boolean, lossPct: number): TabIssue | null {
  if (lost) return { level: "error", key: "linkLost" };
  // Graded as shown, so the same number is the same colour everywhere.
  const pct = Math.round(lossPct);
  if (pct >= LOSS_WARN) return { level: pct >= LOSS_ERROR ? "error" : "warn", key: "linkLossy", vars: { pct } };
  return null;
}

/** A low battery, with its reading. */
export function batteryIssue(t: Pick<Telemetry, "battery_remaining" | "battery_voltage">, p: TabInputs["alertPrefs"]): TabIssue | null {
  const batt = batteryLevel(t, p);
  if (batt === "ok") return null;
  const vars = { pct: t.battery_remaining >= 0 ? isolate(`${t.battery_remaining}%`) : "—", volt: t.battery_voltage.toFixed(1) };
  return { level: batt === "crit" ? "error" : "warn", key: batt === "crit" ? "battCrit" : "battLow", vars };
}

/** Free space in the log folder below these turns the Logs tab amber or red. */
export const DISK_WARN = 2 * 1024 ** 3;
export const DISK_ERROR = 500 * 1024 ** 2;
const VIDEO_ERRORS = new Set(["video.error", "video.decodeError"]);

/** MAV_SYS_STATUS_SENSOR bits: the i18n key (under `drawer.sensor.`) and how bad a fault is. */
export const SENSORS: [bit: number, key: string, level: TabLevel][] = [
  [0x1, "gyro", "error"],
  [0x2, "accel", "error"],
  [0x4, "mag", "error"],
  [0x8, "baro", "error"],
  [0x10, "airspeed", "error"],
  [0x20, "gps", "error"],
  [0x40, "flow", "warn"],
  [0x80, "vision", "warn"],
  [0x100, "laser", "warn"],
  [0x200, "mocap", "warn"],
  [0x400, "rateCtl", "error"],
  [0x800, "attCtl", "error"],
  [0x1000, "yawCtl", "error"],
  [0x2000, "altCtl", "error"],
  [0x4000, "posCtl", "error"],
  [0x8000, "motors", "error"],
  [0x10000, "rc", "warn"],
  [0x20000, "gyro2", "error"],
  [0x40000, "accel2", "error"],
  [0x80000, "mag2", "error"],
  [0x100000, "fence", "error"],
  [0x200000, "ahrs", "error"],
  [0x400000, "terrain", "warn"],
  [0x800000, "reverseMotor", "warn"],
  [0x1000000, "logging", "warn"],
  [0x2000000, "battery", "error"],
  [0x4000000, "proximity", "warn"],
  [0x8000000, "satcom", "warn"],
  [0x20000000, "avoidance", "warn"],
  [0x40000000, "propulsion", "error"],
];
/** The pre-arm bit: ArduPilot clears it while any pre-arm check fails. */
export const SENSOR_PREARM = 0x10000000;

type SensorBits = Pick<Telemetry, "sensors_present" | "sensors_enabled" | "sensors_health">;
/** Sensors that are present and enabled but report unhealthy (SYS_STATUS). */
export const failingSensors = (t: SensorBits) => {
  const bad = t.sensors_present & t.sensors_enabled & ~t.sensors_health;
  return SENSORS.filter(([bit]) => bad & bit);
};

export function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return isolate(`${(n / 1024 ** 3).toFixed(1)} GB`);
  if (n >= 1024 ** 2) return isolate(`${Math.round(n / 1024 ** 2)} MB`);
  return isolate(`${Math.max(0, Math.round(n / 1024))} KB`);
}

const RANK: Record<TabLevel, number> = { ok: 0, warn: 1, error: 2 };

export function tabStates(i: TabInputs): TabStates {
  const issues: Partial<Record<DrawerId, TabIssue[]>> = {};
  const put = (id: DrawerId, issue: TabIssue | null, who?: string | null) => {
    if (issue) (issues[id] ??= []).push(who ? { ...issue, who } : issue);
  };
  const add = (id: DrawerId, level: TabLevel, key: string, vars?: TabIssue["vars"]) => put(id, vars ? { level, key, vars } : { level, key });
  /** About the active vehicle: named when there are several. */
  const addActive = (id: DrawerId, level: TabLevel, key: string, vars?: TabIssue["vars"]) => put(id, vars ? { level, key, vars } : { level, key }, i.who);
  const t = i.t;

  if (!i.connected) add("link", "warn", "notConnected");
  else {
    put("link", linkIssue(i.vehicleLost, t?.link_loss_pct ?? 0), i.who);
    for (const o of i.others ?? []) put("link", linkIssue(o.lost, o.loss), o.name);
    // The most loss first (the sort by level below keeps this order).
    issues.link?.sort((a, b) => Number(b.vars?.pct ?? 0) - Number(a.vars?.pct ?? 0));
  }

  const p = i.preflight;
  if (p) {
    if (p.complete) addActive("preflight", "ok", "preflightDone");
    else addActive("preflight", "warn", "preflightTodo", { count: p.failing.length, items: p.failing.slice(0, 3).join(", ") + (p.failing.length > 3 ? ", …" : "") });
  }

  if (t && !i.vehicleLost) {
    for (const [, key, level] of failingSensors(t)) addActive("safety", level, "sensorFault", { sensor: key });
    if (t.sensors_present & t.sensors_enabled & SENSOR_PREARM && !(t.sensors_health & SENSOR_PREARM) && !t.armed)
      addActive("safety", "warn", i.prearmText ? "prearmMsg" : "prearm", i.prearmText ? { detail: i.prearmText.replace(/^(PreArm|Preflight Fail|Arming denied|Arm)\s*:?\s*/i, "") } : undefined);
    put("alerts", batteryIssue(t, i.alertPrefs), i.who);
  }

  const v = i.video;
  if (VIDEO_ERRORS.has(v.state)) add("video", "error", "videoError", { detail: v.detail ?? "—" });
  if (v.recordFailed) add("video", "error", "recordFailed");
  if (v.state === "video.stalled") add("video", "warn", "videoStalled");

  const l = i.logs;
  if (l?.error) add("logs", "error", "logError", { detail: l.error });
  else if (l?.enabled && l.freeBytes !== null && l.freeBytes < DISK_WARN)
    add("logs", l.freeBytes < DISK_ERROR ? "error" : "warn", l.freeBytes < DISK_ERROR ? "diskFull" : "diskLow", { free: formatBytes(l.freeBytes) });

  if (i.crashed) add("help", "error", "crash");

  const s: TabStates = {};
  for (const [id, list] of Object.entries(issues) as [DrawerId, TabIssue[]][]) {
    list.sort((a, b) => RANK[b.level] - RANK[a.level]);
    s[id] = { level: list[0].level, issues: list };
  }
  return s;
}

/** Packs the states into a string, so a zustand selector only re-renders the tabs when one changes. */
export const packStates = (s: TabStates): string => (Object.keys(s).length ? JSON.stringify(s) : "");

export const unpackStates = (packed: string): TabStates => (packed ? (JSON.parse(packed) as TabStates) : {});
