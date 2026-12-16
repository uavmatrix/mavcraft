// Autopilot checks: why the vehicle can't arm, in one list for both firmwares.
// PX4 reports its health and arming checks through the events protocol (decoded
// in the core, see `HealthStatus`); ArduPilot says "PreArm: …" every 30 s while
// a check fails. Each item names the part it is about and, where MavCraft has a
// page for it, where to fix it.
import { useEffect, useState } from "react";
import { create } from "zustand";
import { useApp } from "./store";
import type { HealthCheck, HealthStatus, Telemetry } from "./core";
import type { SetupPage } from "../views/SetupView";

export type CheckLevel = "error" | "warn";

export interface ChecksItem {
  level: CheckLevel;
  text: string;
  detail?: string;
  /** Health component name ("magnetometer", "gps"…), or "other". */
  component: string;
  /** Parameters the vehicle's explanation mentions. */
  params: string[];
}

export interface ChecksGroup {
  component: string;
  /** Setup page that fixes it, if there is one. */
  fix?: SetupPage;
  items: ChecksItem[];
}

export interface ModeArm {
  label: string;
  canArm: boolean;
  current: boolean;
}

export interface ChecksView {
  source: "px4" | "ardupilot";
  /** Can arm in the mode it is in now; null while unknown. */
  canArm: boolean | null;
  errors: number;
  warnings: number;
  groups: ChecksGroup[];
  /** PX4: arming per flight mode (only the modes the vehicle offers). */
  modes: ModeArm[];
}

/** Health component → the Setup page where it is fixed. */
export const FIX_PAGE: Partial<Record<string, SetupPage>> = {
  magnetometer: "compass",
  accel: "accel",
  gyro: "accel",
  remote_control: "radio",
  motors_escs: "motors",
  battery: "battery",
  differential_pressure: "airspeed",
  distance_sensor: "rangefinder",
  optical_flow: "flow",
  gimbal: "gimbal",
  open_drone_id: "remoteid",
};

const RANK: Record<CheckLevel, number> = { error: 0, warn: 1 };
/** Same order as on the vehicle's own list: errors, then the parts most often at fault. */
const ORDER = ["gps", "global_position_estimate", "local_position_estimate", "magnetometer", "accel", "gyro", "attitude_estimate", "remote_control", "battery", "motors_escs", "system"];

function group(items: ChecksItem[]): ChecksGroup[] {
  const by = new Map<string, ChecksItem[]>();
  for (const it of items) {
    const list = by.get(it.component) ?? [];
    if (!list.some((x) => x.text === it.text)) list.push(it);
    by.set(it.component, list);
  }
  const rank = (g: ChecksGroup) => {
    const worst = Math.min(...g.items.map((i) => RANK[i.level]));
    const o = ORDER.indexOf(g.component);
    return worst * 1000 + (o < 0 ? 50 : o) + (g.component === "other" ? 60 : 0);
  };
  return [...by.entries()]
    .map(([component, list]) => ({ component, fix: FIX_PAGE[component], items: list.sort((a, b) => RANK[a.level] - RANK[b.level]) }))
    .sort((a, b) => rank(a) - rank(b));
}

const levelOf = (c: HealthCheck): CheckLevel | null => (c.severity <= 3 ? "error" : c.severity <= 5 ? "warn" : null);

/** PX4: the report, seen from the mode the vehicle is in. `modes` are the vehicle's flight modes. */
export function fromPx4(status: HealthStatus | null, customMode: number, modes: { custom_mode: number; name: string }[]): ChecksView | null {
  const r = status?.report;
  if (!r) return null;
  const current = r.modes.find((m) => m.custom_modes.includes(customMode));
  const bit = (i: number) => 2 ** i;
  // Checks for this mode (or every check, if the mode is not in any group).
  const relevant = r.checks.filter((c) => !current || Math.floor(c.modes / bit(current.index)) % 2 === 1);
  const items: ChecksItem[] = [];
  for (const c of relevant) {
    const level = levelOf(c);
    if (!level) continue;
    items.push({ level, text: c.text, detail: c.description || undefined, component: c.component ?? "other", params: c.params });
  }
  const offered = new Set(modes.map((m) => m.custom_mode));
  const named = new Map(modes.map((m) => [m.custom_mode, m.name]));
  const modeList: ModeArm[] = r.modes
    .filter((m) => m.custom_modes.some((c) => offered.has(c)))
    .map((m) => ({ label: named.get(m.custom_modes.find((c) => offered.has(c))!) ?? m.label, canArm: m.can_arm, current: m === current }));
  return {
    source: "px4",
    canArm: current ? current.can_arm : null,
    errors: items.filter((i) => i.level === "error").length,
    warnings: items.filter((i) => i.level === "warn").length,
    groups: group(items),
    modes: modeList,
  };
}

// ---------------------------------------------------------------- ArduPilot

const PREARM = /^(?:PreArm|Arm)\s*:\s*/i;
/** ArduPilot repeats failing pre-arm messages every 30 s while disarmed. */
export const PREARM_FRESH_MS = 40_000;

/** ArduPilot's words → the health component they are about. First match wins. */
const AP_PARTS: [RegExp, string][] = [
  [/\b(compass|mag(netometer)?|COMPASS_)/i, "magnetometer"],
  [/\b(gyro)/i, "gyro"],
  [/\b(accel|INS|3D Accel|inertial)/i, "accel"],
  [/\b(GPS|satellites|HDOP|fix)\b/i, "gps"],
  [/\b(EKF|AHRS|position estimate|attitude)/i, "global_position_estimate"],
  [/\b(RC|radio|throttle|roll|pitch|yaw)\b/i, "remote_control"],
  [/\b(batt(ery)?|voltage)/i, "battery"],
  [/\b(airspeed)/i, "differential_pressure"],
  [/\b(rangefinder|proximity)/i, "distance_sensor"],
  [/\b(motor|ESC|servo|BRD_SAFETY|safety switch)/i, "motors_escs"],
  [/\b(baro(meter)?)/i, "absolute_pressure"],
  [/\b(logging|SD card|log)/i, "logging"],
  [/\b(fence)/i, "mission"],
  [/\b(Remote ?ID|ODID|OpenDroneID)/i, "open_drone_id"],
];

const PARAM = /\b([A-Z][A-Z0-9]{1,}_[A-Z0-9_]+)\b/g;

/** ArduPilot: the fresh "PreArm: …" texts. `canArm` from the SYS_STATUS pre-arm bit. */
export function fromArduPilot(texts: string[], t: Pick<Telemetry, "sensors_present" | "sensors_health"> | null): ChecksView | null {
  const PREARM_BIT = 0x10000000;
  const known = !!t && (t.sensors_present & PREARM_BIT) !== 0;
  const canArm = known ? (t!.sensors_health & PREARM_BIT) !== 0 : null;
  if (canArm !== false && !texts.length) return canArm === null ? null : { source: "ardupilot", canArm, errors: 0, warnings: 0, groups: [], modes: [] };
  // Once the bit says it can arm, old texts no longer apply.
  const items: ChecksItem[] = canArm
    ? []
    : texts.map((raw) => {
        const text = raw.replace(PREARM, "");
        const component = AP_PARTS.find(([re]) => re.test(text))?.[1] ?? "other";
        return { level: "error" as const, text, component, params: [...new Set(text.match(PARAM) ?? [])] };
      });
  return { source: "ardupilot", canArm, errors: items.length, warnings: 0, groups: group(items), modes: [] };
}

/** Arrival times (performance.now()) of ArduPilot pre-arm texts, newest wins. */
const apTexts = new Map<string, number>();

export function noteAutopilotText(text: string, now = performance.now()) {
  if (!PREARM.test(text)) return;
  apTexts.set(text, now);
  if (apTexts.size > 40) apTexts.delete(apTexts.keys().next().value!);
}

export function freshPrearmTexts(now = performance.now()): string[] {
  return [...apTexts.entries()].filter(([, at]) => now - at < PREARM_FRESH_MS).map(([text]) => text);
}

export function clearAutopilotTexts() {
  apTexts.clear();
}

// ---------------------------------------------------------------- store

/** The active vehicle's PX4 health report, from the core's healthChecks events. */
export const useHealth = create<{ status: HealthStatus | null }>(() => ({ status: null }));

/** The active vehicle's autopilot checks, while it is connected. */
export function useAutopilotChecks(): ChecksView | null {
  const fw = useApp((s) => (s.connected && s.vehicleSeen && s.t ? s.t.firmware : null));
  const customMode = useApp((s) => s.t?.custom_mode ?? 0);
  const present = useApp((s) => s.t?.sensors_present ?? 0);
  const health = useApp((s) => s.t?.sensors_health ?? 0);
  const modes = useApp((s) => s.modes);
  const status = useHealth((h) => h.status);
  // ArduPilot texts age out: look again every few seconds.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (fw !== "ardupilot") return;
    const id = window.setInterval(() => setTick((n) => n + 1), 5000);
    return () => window.clearInterval(id);
  }, [fw]);
  if (fw === "px4") return fromPx4(status, customMode, modes);
  if (fw === "ardupilot") return fromArduPilot(freshPrearmTexts(), { sensors_present: present, sensors_health: health });
  return null;
}
