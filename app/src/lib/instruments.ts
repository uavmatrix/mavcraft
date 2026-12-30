// Round cockpit instruments for the Fly view: attitude indicator, round gauges
// (any value: airspeed, vertical speed, altimeter, battery, RPM, G-meter …),
// compass / HSI, turn coordinator and clock. The drawing lives in
// components/Instruments.tsx; this module holds their options, presets and
// the maths (scale angles, colour bands, slip ball, turn rate, pressure
// altitude, course deviation), so it can be tested without a DOM.
import { approachDeg360 } from "./angles";
import type { Telemetry } from "./core";
import { baseField, type Field } from "./fields";
import type { GadgetCfg, GadgetKind } from "./store";

export const INST_KINDS = ["attitude", "gauge", "compass", "turn", "clock"] as const;
export type InstKind = (typeof INST_KINDS)[number];
export const isInst = (k: GadgetKind): k is InstKind => (INST_KINDS as readonly string[]).includes(k);

/** A coloured range on a gauge's scale, in the value's shown units. */
export interface Band {
  from: number;
  to: number;
  /** A BAND_COLORS key or a CSS colour. */
  color: string;
}

export type GaugeStyle = "needle" | "arc" | "both" | "altimeter";
export type Gap = "bottom" | "right" | "top" | "left";

/** Every instrument option. Absent keys use INST_DEFAULTS for that kind. */
export interface InstOpts {
  // --- every instrument
  /** The metal ring around the dial. */
  bezel?: boolean;
  /** A square mounting plate with four screws behind it. */
  plate?: boolean;
  /** A soft glass reflection over the face. */
  glare?: boolean;
  /** Face colour (CSS). */
  faceColor?: string;
  /** Scale marks and numbers (CSS). */
  marks?: string;
  /** Needle or pointer colour (CSS). */
  needle?: string;
  /** Text under or inside the dial (empty hides it). */
  label?: string;
  /** "OFF" flag while the value is missing. */
  flag?: boolean;

  // --- attitude indicator
  ladder?: boolean;
  /** Degrees between ladder rungs. */
  ladderStep?: number;
  ladderNums?: boolean;
  rollScale?: boolean;
  rollPointer?: boolean;
  slip?: boolean;
  heading?: boolean;
  /** Roll and pitch numbers. */
  readout?: boolean;
  symbol?: "wings" | "chevron" | "delta";
  symbolColor?: string;
  sky?: string;
  ground?: string;
  horizon?: string;

  // --- round gauge
  style?: GaugeStyle;
  /** Degrees the scale covers (90..360). */
  sweep?: number;
  /** Where the opening of the scale is. */
  gap?: Gap;
  /** Colour bands; absent: from the value's warning limits. Empty: none. */
  bands?: Band[];
  /** Numbered marks along the scale. */
  ticks?: number;
  /** Small marks between numbered ones. */
  minor?: number;
  nums?: boolean;
  /** Numbers on the scale divided by this (×100 on a VSI in ft/min). */
  numDiv?: number;
  /** Words at the two ends instead of numbers (E / F). */
  ends?: [string, string];
  /** The value in digits. */
  value?: boolean;
  /** The unit under the value. */
  unit?: boolean;
  decimals?: number;
  /** A second value in a small window (gadget field key). */
  sub?: string;
  /** Lowest and highest value since the last reset, as thin needles. */
  peaks?: boolean;
  /** Altimeter: altitude from static pressure and this setting (hPa) instead of the vehicle's. */
  baro?: boolean;
  qnh?: number;
  /** Battery gauge: cells in series the scale was made for (none: the vehicle's report, else a guess). */
  cells?: number;

  // --- compass
  /** The card turns with the heading (true) or stays north up with a turning pointer. */
  turnCard?: boolean;
  home?: boolean;
  wp?: boolean;
  cog?: boolean;
  wind?: boolean;
  /** HSI: course pointer and deviation bar on the leg being flown. */
  hsi?: boolean;
  /** HSI: metres off track for one dot. */
  dot?: number;
  cardinals?: boolean;

  // --- clock
  /** Analogue time is UTC. */
  utc?: boolean;
  /** Seconds hand. */
  seconds?: boolean;
  /** Flight timer window (time armed). */
  timer?: boolean;
}

export type InstDefaults = Required<Pick<InstOpts, "bezel" | "plate" | "glare" | "faceColor" | "marks" | "needle" | "flag">>;

const COMMON: InstDefaults = { bezel: true, plate: false, glare: true, faceColor: "#141618", marks: "#e8eaed", needle: "#f5f5f5", flag: true };

export const INST_DEFAULTS: Record<InstKind, InstOpts & InstDefaults> = {
  attitude: {
    ...COMMON,
    ladder: true,
    ladderStep: 10,
    ladderNums: true,
    rollScale: true,
    rollPointer: true,
    slip: false,
    heading: false,
    readout: false,
    symbol: "wings",
    symbolColor: "#ffcc00",
    sky: "#2f7fd1",
    ground: "#8a5a2b",
    horizon: "#ffffff",
  },
  gauge: { ...COMMON, style: "both", sweep: 270, gap: "bottom", ticks: 5, minor: 4, nums: true, numDiv: 1, value: true, unit: true, peaks: false, baro: false, qnh: 1013.25 },
  compass: { ...COMMON, needle: "var(--primary)", turnCard: true, home: true, wp: true, cog: false, wind: false, hsi: false, dot: 10, cardinals: true },
  turn: { ...COMMON, slip: true, symbolColor: "#f5f5f5" },
  clock: { ...COMMON, utc: false, seconds: true, timer: true },
};

/** One option: the gadget's own, else the kind's default. */
export function opt<K extends keyof InstOpts>(g: Pick<GadgetCfg, "kind" | "inst">, k: K): InstOpts[K] {
  const v = g.inst?.[k];
  if (v !== undefined) return v;
  return isInst(g.kind) ? (INST_DEFAULTS[g.kind] as InstOpts)[k] : undefined;
}

/** Options with keys equal to the kind's default left out (so defaults can improve later). */
export function cleanInst(kind: InstKind, o: InstOpts): InstOpts | undefined {
  const d = INST_DEFAULTS[kind] as InstOpts;
  const out: InstOpts = {};
  for (const [k, v] of Object.entries(o) as [keyof InstOpts, unknown][]) {
    if (v === undefined || JSON.stringify(v) === JSON.stringify(d[k])) continue;
    (out as Record<string, unknown>)[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------- colours

export const BAND_COLORS: Record<string, string> = {
  green: "#2fbf5b",
  yellow: "#f2c230",
  orange: "#ff8a1f",
  red: "#e5413a",
  white: "#e8eaed",
  blue: "#3d8bfd",
};
export const bandColor = (c: string) => BAND_COLORS[c] ?? c;

/** Swatches the settings offer for faces, marks, needles and horizon parts. */
export const SWATCHES = ["#f5f5f5", "#e8eaed", "#ffcc00", "#ff8a1f", "#e5413a", "#2fbf5b", "#3d8bfd", "#2f7fd1", "#5ab0ff", "#8a5a2b", "#6b4423", "#141618", "#000000", "#2a2d31"];

// ---------------------------------------------------------------- gauge scale

/**
 * Where the scale starts, clockwise from 12 o'clock in degrees, for a scale
 * of `sweep` degrees with its opening centred at `gap`.
 */
export function scaleStart(sweep: number, gap: Gap): number {
  const centre = { top: 0, right: 90, bottom: 180, left: 270 }[gap];
  return sweep >= 360 ? 0 : centre + (360 - sweep) / 2;
}

/** A value's angle on the scale (clockwise from 12 o'clock), clamped to the ends. */
export function valueAngle(v: number, min: number, max: number, sweep: number, gap: Gap): number {
  const f = Math.max(0, Math.min(1, (v - min) / (max - min || 1)));
  return scaleStart(sweep, gap) + f * Math.min(360, sweep);
}

/** A point at `r` from (cx, cy), `deg` clockwise from 12 o'clock. */
export function at(cx: number, cy: number, r: number, deg: number): [number, number] {
  const a = ((deg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}

/** An SVG arc path from `a` to `b` degrees (clockwise, `b` > `a`). */
export function arcD(cx: number, cy: number, r: number, a: number, b: number): string {
  if (b - a >= 359.99) b = a + 359.99;
  const [x0, y0] = at(cx, cy, r, a);
  const [x1, y1] = at(cx, cy, r, b);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

/** The colour bands a gauge shows: its own, or ones from the value's warning limits. */
export function gaugeBands(own: Band[] | undefined, f: Pick<Field, "bad" | "warn" | "crit">, min: number, max: number): Band[] {
  if (own) return own;
  const { warn, crit } = f;
  if (f.bad === "none" || (warn === undefined && crit === undefined)) return [];
  const w = warn ?? crit!;
  const c = crit ?? max;
  if (f.bad === "high")
    return [
      { from: Math.max(min, 0), to: w, color: "green" },
      { from: w, to: c, color: "yellow" },
      ...(crit !== undefined ? [{ from: c, to: max, color: "red" }] : []),
    ];
  if (f.bad === "low")
    return [
      ...(crit !== undefined ? [{ from: min, to: crit, color: "red" }] : []),
      { from: crit ?? min, to: w, color: "yellow" },
      { from: w, to: max, color: "green" },
    ];
  // Both ways from zero.
  return [
    ...(crit !== undefined ? [{ from: min, to: -crit, color: "red" }] : []),
    { from: Math.max(min, -c), to: -w, color: "yellow" },
    { from: -w, to: w, color: "green" },
    { from: w, to: Math.min(max, c), color: "yellow" },
    ...(crit !== undefined ? [{ from: crit, to: max, color: "red" }] : []),
  ].filter((b) => b.to > b.from);
}

/** The colour band a value is in (the last that holds it), if any. */
export function bandAt(bands: Band[], v: number): Band | undefined {
  let hit: Band | undefined;
  for (const b of bands) if (v >= Math.min(b.from, b.to) && v <= Math.max(b.from, b.to)) hit = b;
  return hit;
}

/** A guess at cells in series from the pack voltage now. Only a guess: a flat 6S
 * reads like a healthy 5S, so a reported or user-set count always wins over it. */
export function guessCells(volts: number): number {
  return isFinite(volts) && volts > 2 ? Math.max(1, Math.round(volts / 3.9)) : 3;
}

/** A battery gauge for `cells` in series: its empty-to-full range and bands. */
export function batteryScale(cells: number): { min: number; max: number; bands: Band[] } {
  cells = Math.max(1, Math.round(cells) || 1);
  const v = (x: number) => Math.round(x * cells * 10) / 10;
  return {
    min: v(3.2),
    max: v(4.2),
    bands: [
      { from: v(3.2), to: v(3.5), color: "red" },
      { from: v(3.5), to: v(3.7), color: "yellow" },
      { from: v(3.7), to: v(4.2), color: "green" },
    ],
  };
}

// ---------------------------------------------------------------- presets

export interface GaugePreset {
  id: string;
  /** Translation key of its name under instruments.preset. */
  field: string;
  /** Kind of gadget it opens (a gauge unless said). */
  kind?: InstKind;
  inst?: InstOpts;
  min?: number;
  max?: number;
  w?: number;
  /** Shown only when the vehicle sends it. */
  needs?: (t: Telemetry | null, raw: (k: string) => number) => boolean;
}

export const GAUGE_PRESETS: GaugePreset[] = [
  { id: "asi", field: "airspeed", inst: { style: "needle", sweep: 300, label: "ASI" } },
  { id: "vsi", field: "climb", inst: { style: "needle", sweep: 320, gap: "right", label: "VSI", ticks: 4, minor: 4 } },
  { id: "alt", field: "alt_msl", inst: { style: "altimeter", sweep: 360, label: "ALT", ticks: 10, minor: 4 } },
  { id: "battery", field: "battery_voltage", inst: { style: "arc", sweep: 250, label: "BAT", sub: "battery_remaining", ticks: 5, minor: 1, nums: false } },
  { id: "fuel", field: "battery_remaining", min: 0, max: 100, inst: { style: "needle", sweep: 120, gap: "bottom", label: "FUEL", ends: ["E", "F"], ticks: 4, minor: 1, nums: false, value: false, bands: [{ from: 0, to: 15, color: "red" }, { from: 15, to: 30, color: "yellow" }] } },
  { id: "throttle", field: "throttle", min: 0, max: 100, inst: { style: "both", sweep: 270, label: "THR", ticks: 5, minor: 1, bands: [] } },
  { id: "rotor", field: "mav:RPM.rpm1", inst: { style: "both", label: "ROTOR", ticks: 6, minor: 4, numDiv: 100 }, needs: (_t, raw) => isFinite(raw("mav:RPM.rpm1")) },
  { id: "engine", field: "mav:EFI_STATUS.rpm", inst: { style: "both", label: "RPM", ticks: 8, minor: 4, numDiv: 1000 }, needs: (_t, raw) => isFinite(raw("mav:EFI_STATUS.rpm")) },
  { id: "gload", field: "g_load", min: -2, max: 6, inst: { style: "needle", sweep: 300, label: "G", unit: false, ticks: 8, minor: 1, peaks: true, decimals: 1 }, needs: (t) => !!t?.has_accel },
  { id: "aoa", field: "aoa", min: -10, max: 25, inst: { style: "needle", sweep: 240, label: "AOA", ticks: 7, minor: 4, bands: [{ from: 15, to: 25, color: "red" }, { from: 10, to: 15, color: "yellow" }] }, needs: (t) => !!t?.has_aoa },
];

/**
 * A gauge's options once it shows another value. What a preset or the user
 * made for the old value goes: its colour bands, its cell count, what its
 * numbers were divided by, and the name, end marks, second value and hidden
 * numbers the preset came with. The looks stay, and so does a name the user
 * typed. An altimeter's hands only make sense for a height.
 */
export function instForField(inst: InstOpts | undefined, from: string, to: string): InstOpts | undefined {
  if (!inst || from === to) return inst;
  const out: InstOpts = { ...inst };
  for (const k of ["bands", "cells", "numDiv", "baro", "qnh"] as const) delete out[k];
  for (const p of GAUGE_PRESETS) {
    if (p.field !== from || !p.inst) continue;
    for (const k of ["label", "ends", "sub", "nums", "value", "unit", "decimals"] as const) if (JSON.stringify(out[k]) === JSON.stringify(p.inst[k])) delete out[k];
  }
  if (out.style === "altimeter" && baseField(to)?.dim !== "alt") {
    delete out.style;
    delete out.sweep;
    delete out.ticks;
  }
  return cleanInst("gauge", out);
}

// ---------------------------------------------------------------- attitude and turn

const G = 9.80665;

/**
 * The slip ball's offset, -1 (full left) .. 1 (full right). From the IMU's
 * sideways force when the vehicle sends it; otherwise estimated from the
 * turn: a coordinated turn has speed × yaw rate = g × sin(bank).
 */
export function slipBall(t: Pick<Telemetry, "roll" | "yawspeed" | "airspeed" | "groundspeed" | "has_accel" | "accel_y" | "accel_z">): number {
  let lateral: number; // sideways force over vertical, positive right
  if (t.has_accel && t.accel_y !== undefined && t.accel_z !== undefined && t.accel_z < -0.2) {
    lateral = t.accel_y / -t.accel_z;
  } else {
    const v = t.airspeed > 1 ? t.airspeed : t.groundspeed;
    lateral = (v * t.yawspeed - G * Math.sin(t.roll)) / G;
  }
  // The ball runs the other way from the force on the aircraft; ±0.2 g is full deflection.
  return Math.max(-1, Math.min(1, -lateral / 0.2));
}

/** Turn rate over the ground, degrees per second (right positive), from body rates and attitude. */
export function turnRate(t: Pick<Telemetry, "roll" | "pitch" | "pitchspeed" | "yawspeed">): number {
  const c = Math.cos(t.pitch);
  if (Math.abs(c) < 0.05) return 0;
  return (((t.pitchspeed * Math.sin(t.roll) + t.yawspeed * Math.cos(t.roll)) / c) * 180) / Math.PI;
}

/** Standard rate turn: 3°/s (a full circle in two minutes). */
export const STANDARD_RATE = 3;

// ---------------------------------------------------------------- altimeter

/** Altitude (m) from static pressure (hPa) and the altimeter setting (hPa), ISA. */
export function pressureAlt(p: number, qnh: number): number {
  if (!(p > 0 && qnh > 0)) return NaN;
  return 44330.8 * (1 - (p / qnh) ** 0.190263);
}

/** Altimeter hands, as fractions of a turn: hundreds, thousands and ten-thousands. */
export function altHands(alt: number): [number, number, number] {
  const a = isFinite(alt) ? alt : 0;
  const frac = (x: number) => ((x % 1) + 1) % 1;
  return [frac(a / 1000), frac(a / 10000), frac(a / 100000)];
}

// ---------------------------------------------------------------- compass / HSI

/** Shortest signed difference b - a in degrees (-180..180]. */
export function angleDiff(a: number, b: number): number {
  const d = (((b - a) % 360) + 540) % 360 - 180;
  return d === -180 ? 180 : d;
}

/** Initial great-circle bearing from one point to another, degrees 0..360. */
export function bearingTo(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = Math.PI / 180;
  const y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
  const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
  return ((Math.atan2(y, x) / r) % 360 + 360) % 360;
}

/**
 * How far right of its track the aircraft is, in metres. ArduPlane and Rover
 * count left as positive (AP_L1_Control, AR_WPNav), PX4 right. ArduCopter
 * sends only the distance, no side.
 */
export function rightOfTrack(t: Pick<Telemetry, "xtrack_error" | "firmware">): number {
  return t.firmware === "ardupilot" ? -t.xtrack_error : t.xtrack_error;
}

/** HSI deviation bar offset in dots (±2.5 at most), from metres off track (right of track positive). */
export function deviationDots(xtrack: number, dot: number): number {
  if (!isFinite(xtrack) || !(dot > 0)) return 0;
  return Math.max(-2.5, Math.min(2.5, xtrack / dot));
}

// ---------------------------------------------------------------- flight timer

/** Time armed for a vehicle: `since` when it is armed now (ms), and what the flight took once it is over (s). */
interface ArmTimer {
  since: number | null;
  total: number;
}

/** For each vehicle: running while armed, kept after disarming until the next arm. */
const armed = new Map<number, ArmTimer>();
/** Timers of the main window for a window opened later, by wall clock: each window counts its own milliseconds. */
const ARM_KEY = "mavcraft.armTimers";
let shares = false;

/** The main window: forget the timers of the last session and keep the ones of this for windows opened later. */
export function shareArmTimers() {
  shares = true;
  writeArmTimers({});
}

function readArmTimers(): Record<string, ArmTimer> {
  try {
    return JSON.parse(localStorage.getItem(ARM_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

function writeArmTimers(all: Record<string, ArmTimer>) {
  try {
    localStorage.setItem(ARM_KEY, JSON.stringify(all));
  } catch {
    // Without storage a window opened in flight counts from when it opened.
  }
}

/** Follow arming of `t` at `now` (ms) and return its timer, seconds. */
export function armTimer(t: Pick<Telemetry, "sysid" | "armed"> | null, now: number): number {
  if (!t) return NaN;
  // From this window's clock to the wall clock.
  const wall = Date.now() - now;
  let a = armed.get(t.sysid);
  if (!a) {
    a = { since: null, total: 0 };
    const other = shares ? undefined : readArmTimers()[t.sysid];
    if (other) a = { since: other.since === null ? null : other.since - wall, total: other.total };
    armed.set(t.sysid, a);
  }
  const was = a.since;
  if (t.armed && a.since === null) {
    a.since = now;
    a.total = 0;
  } else if (!t.armed && a.since !== null) {
    a.total = (now - a.since) / 1000;
    a.since = null;
  }
  if (shares && a.since !== was) {
    writeArmTimers({ ...readArmTimers(), [t.sysid]: { since: a.since === null ? null : a.since + wall, total: a.total } });
  }
  return a.since !== null ? (now - a.since) / 1000 : a.total;
}

/** Read `sysid`'s timer at `now` (ms) without following arming: seconds, NaN for no vehicle, 0 before its first update. */
export function armTime(sysid: number | null | undefined, now: number): number {
  if (sysid == null) return NaN;
  const a = armed.get(sysid);
  if (!a) return 0;
  return a.since !== null ? Math.max(0, (now - a.since) / 1000) : a.total;
}

/** h:mm:ss, or mm:ss under an hour. */
export function fmtTimer(s: number): string {
  if (!isFinite(s)) return "--:--";
  const n = Math.max(0, Math.floor(s));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const ss = n % 60;
  const p = (x: number) => String(x).padStart(2, "0");
  return h ? `${h}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`;
}

/** Default size of each instrument. */
export const INST_SIZE: Record<InstKind, number> = { attitude: 200, gauge: 180, compass: 200, turn: 180, clock: 160 };

/**
 * A shown value one frame of `dt` seconds closer to `target` (exponential,
 * `rate` per second). `wrap`: a compass angle, which goes the short way and
 * stays on 0..360, so a needle doesn't sweep back round its dial past north.
 */
export function easeValue(cur: number, target: number, dt: number, rate: number, wrap = false): number {
  if (!isFinite(cur)) return target;
  const k = 1 - Math.exp(-dt * rate);
  return wrap ? approachDeg360(cur, target, k) : cur + (target - cur) * k;
}
