// Telemetry values a gadget can show. `bad` says which direction is dangerous:
// "low" (battery), "high" (vibration), or "both" (attitude).
import type { TFunction } from "i18next";
import type { Telemetry } from "./core";
import { fixed, prefs, toDisplay, unitOf, type Dim } from "./units";
import { STATUS_FIELDS, knownMav } from "./status";
import { wrap360 } from "./angles";
import { DRIVER_MSG, driverValuesRev } from "./driverKeys";

export interface Field {
  key: string;
  unit: string;
  /** Fixed decimals, or -1 to pick them from the value (raw MAVLink fields). */
  decimals: number;
  min: number;
  max: number;
  bad: "low" | "high" | "both" | "none";
  warn?: number;
  crit?: number;
  get: (t: Telemetry) => number;
  /** Set for values shown in the user's units; the list below is SI and `field()` converts. */
  dim?: Dim;
  /** Translation key and values of its name, when it is not `field.<key>`. */
  label?: [string, Record<string, unknown>?];
  /** Raw MAVLink fields with a known meaning: factor to the unit above (mV to V). */
  scale?: number;
  /** Raw values that mean "not available" (UINT16_MAX for an unused cell). */
  invalid?: number[];
  /** A compass angle: always shown 0..360, and graphs break the line where it wraps past north. */
  wrap?: boolean;
}

/** MAVLink's 8-bit signal strengths are 0..254; UINT8_MAX means "unknown". */
const u8Value = (v: number) => (v === 255 ? NaN : v);

export const FIELDS: Field[] = [
  { key: "airspeed", unit: "m/s", dim: "speed", decimals: 1, min: 0, max: 40, bad: "high", warn: 28, crit: 34, get: (t) => t.airspeed },
  { key: "groundspeed", unit: "m/s", dim: "speed", decimals: 1, min: 0, max: 40, bad: "high", warn: 28, crit: 34, get: (t) => t.groundspeed },
  { key: "alt_rel", unit: "m", dim: "alt", decimals: 1, min: 0, max: 150, bad: "high", warn: 110, crit: 120, get: (t) => t.alt_rel },
  { key: "alt_msl", unit: "m", dim: "alt", decimals: 0, min: 0, max: 3000, bad: "none", get: (t) => t.alt_msl },
  { key: "climb", unit: "m/s", dim: "vspeed", decimals: 1, min: -10, max: 10, bad: "both", warn: 5, crit: 8, get: (t) => t.climb },
  { key: "heading", unit: "°", decimals: 0, min: 0, max: 360, bad: "none", wrap: true, get: (t) => wrap360(t.heading) },
  { key: "throttle", unit: "%", decimals: 0, min: 0, max: 100, bad: "high", warn: 80, crit: 95, get: (t) => t.throttle },
  { key: "battery_voltage", unit: "V", decimals: 2, min: 10, max: 26, bad: "low", get: (t) => t.battery_voltage },
  { key: "battery_remaining", unit: "%", decimals: 0, min: 0, max: 100, bad: "low", warn: 30, crit: 15, get: (t) => (t.battery_remaining < 0 ? NaN : t.battery_remaining) },
  { key: "battery_current", unit: "A", decimals: 1, min: 0, max: 100, bad: "high", warn: 60, crit: 80, get: (t) => t.battery_current },
  { key: "dist_to_home", unit: "m", dim: "dist", decimals: 0, min: 0, max: 2000, bad: "high", warn: 1000, crit: 1500, get: (t) => (t.has_home ? t.dist_to_home : NaN) },
  { key: "wp_dist", unit: "m", dim: "dist", decimals: 0, min: 0, max: 1000, bad: "none", get: (t) => t.wp_dist },
  { key: "roll", unit: "°", decimals: 0, min: -60, max: 60, bad: "both", warn: 35, crit: 45, get: (t) => (t.roll * 180) / Math.PI },
  { key: "pitch", unit: "°", decimals: 0, min: -60, max: 60, bad: "both", warn: 30, crit: 40, get: (t) => (t.pitch * 180) / Math.PI },
  { key: "gps_sats", unit: "", decimals: 0, min: 0, max: 30, bad: "low", warn: 10, crit: 6, get: (t) => t.gps_sats },
  { key: "gps_hdop", unit: "", decimals: 2, min: 0, max: 5, bad: "high", warn: 1.5, crit: 2.5, get: (t) => t.gps_hdop },
  { key: "vibration", unit: "m/s²", decimals: 1, min: 0, max: 90, bad: "high", warn: 30, crit: 60, get: (t) => Math.max(t.vibe_x, t.vibe_y, t.vibe_z) },
  { key: "rssi", unit: "", decimals: 0, min: 0, max: 254, bad: "low", get: (t) => u8Value(t.rssi) },
  { key: "link_loss", unit: "%", decimals: 1, min: 0, max: 100, bad: "high", warn: 5, crit: 20, get: (t) => t.link_loss_pct },
];

// Any numeric MAVLink field, keyed `mav:MESSAGE.field` (or `field[i]`). Their
// latest values land in `mavValues` (see mavFields.ts); range and thresholds
// are unknown, so gadgets get a neutral default the user can change.
export const MAV = "mav:";
export const isMav = (k: string) => k.startsWith(MAV);
export const mavKey = (msg: string, f: string) => `${MAV}${msg}.${f}`;
/** Latest value of each `mav:` key shown by a gadget on this window. */
export const mavValues = new Map<string, number>();

const BY_KEY = new Map([...FIELDS, ...STATUS_FIELDS].map((f) => [f.key, f]));
/**
 * Ranges for balloons and rockets, which climb to 40 km, fall at 50 m/s and
 * fly far: the usual drone limits would keep their read-outs red all flight.
 */
const HIGH_ALT: Record<string, Partial<Field>> = {
  alt_rel: { max: 40_000, bad: "none" },
  alt_msl: { max: 40_000 },
  climb: { min: -50, max: 50, bad: "none" },
  airspeed: { max: 400, bad: "none" },
  groundspeed: { max: 400, bad: "none" },
  dist_to_home: { max: 200_000, bad: "none" },
};

let profile: "default" | "highAlt" = "default";
/** Use the balloon and rocket ranges (or the usual ones) for the built-in fields. */
export function setFieldProfile(p: "default" | "highAlt") {
  profile = p;
}
export const fieldProfile = () => profile;

/** Fields with a unit, converted to the current display units; rebuilt when they change. */
let shownSig = "";
const SHOWN = new Map<string, Field>();
function shown(base: Field): Field {
  const f = profile === "highAlt" && HIGH_ALT[base.key] ? { ...base, ...HIGH_ALT[base.key] } : base;
  if (!f.dim) return f;
  const u = prefs();
  const sig = `${u.dist}|${u.alt}|${u.speed}|${u.vspeed}|${u.temp}|${profile}`;
  if (sig !== shownSig) {
    shownSig = sig;
    SHOWN.clear();
  }
  let c = SHOWN.get(f.key);
  if (!c) {
    const dim = f.dim;
    const conv = (v: number | undefined) => (v === undefined ? undefined : toDisplay(dim, v, u));
    const metric = toDisplay(dim, 1, u) === 1;
    c = {
      ...f,
      unit: unitOf(dim, u),
      // ft/min climb rates are big numbers: no decimals.
      decimals: dim === "vspeed" && u.vspeed === "ft/min" ? 0 : f.decimals,
      // Converted ends are rounded out to a round number, so a gauge's scale reads ±2000 ft/min, not ±1969.
      min: metric ? f.min : roundEnd(toDisplay(dim, f.min, u), "min"),
      max: metric ? f.max : roundEnd(toDisplay(dim, f.max, u), "max"),
      warn: metric ? f.warn : conv(f.warn),
      crit: metric ? f.crit : conv(f.crit),
      get: (t) => toDisplay(dim, f.get(t), u),
    };
    SHOWN.set(f.key, c);
  }
  return c;
}

const ROUND_STEPS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
/**
 * A scale end in other units, rounded outwards to a round number (1, 1.2, 1.5,
 * 2, 2.5, 3, 4, 5, 6, 8 × 10ⁿ): a top end up, a bottom end down, so the scale
 * only ever grows and no reading in range falls off it.
 */
export function roundEnd(v: number, end: "min" | "max"): number {
  if (!isFinite(v) || v === 0) return v;
  const a = Math.abs(v);
  // Away from zero for a top end above zero or a bottom end below it; towards zero otherwise.
  const out = (v > 0) === (end === "max");
  const p = 10 ** Math.floor(Math.log10(a));
  // A hair off a step (from float conversion) counts as that step.
  const step = out ? ROUND_STEPS.find((k) => k * p >= a * (1 - 1e-9))! : [...ROUND_STEPS].reverse().find((k) => k * p <= a * (1 + 1e-9))!;
  return Math.sign(v) * +(step * p).toPrecision(3);
}

/** Driver values' names and units as of the last plugin list (or language). */
let driverRev = -1;
function forgetOldDriverFields() {
  if (driverRev === driverValuesRev) return;
  driverRev = driverValuesRev;
  const prefix = `${MAV}${DRIVER_MSG}`;
  for (const k of [...BY_KEY.keys()]) if (k.startsWith(prefix)) BY_KEY.delete(k);
  for (const k of [...SHOWN.keys()]) if (k.startsWith(prefix)) SHOWN.delete(k);
}

/** A field in the current display units. A gadget's own min/max/warn are in these units too. */
export function field(k: string): Field {
  forgetOldDriverFields();
  const f = BY_KEY.get(k);
  if (f) return shown(f);
  if (!isMav(k)) return FIELDS[0];
  // A raw field we know (a battery cell, an IMU axis) gets a name, a unit and a scale.
  const known = knownMav(k.slice(MAV.length));
  const m: Field = known
    ? { min: 0, max: 100, bad: "none", ...known, key: k, get: () => scaleRaw(known, mavValues.get(k) ?? NaN) }
    : { key: k, unit: "", decimals: -1, min: 0, max: 100, bad: "none", get: () => mavValues.get(k) ?? NaN };
  // A driver value's name comes with the plugin list: not kept until it has one.
  if (!k.startsWith(`${MAV}${DRIVER_MSG}`) || m.label) BY_KEY.set(k, m);
  return shown(m);
}

/**
 * A value as it is kept, in its own units (SI for values with a `dim`), not the
 * user's display units; null for a key that names no value. For rules that
 * must mean the same whatever units are shown.
 */
export function baseField(k: string): Field | null {
  if (isMav(k)) field(k); // registers a raw field
  return BY_KEY.get(k) ?? null;
}

/** A raw MAVLink value in the field's unit (SI for fields with a `dim`); NaN when it means "none". */
export function scaleRaw(f: Pick<Field, "scale" | "invalid" | "wrap">, raw: number): number {
  if (!isFinite(raw) || f.invalid?.includes(raw)) return NaN;
  const v = f.scale === undefined ? raw : raw * f.scale;
  return f.wrap ? wrap360(v) : v;
}

/** A raw MAVLink value as `field(k)` shows it: scaled and in the user's units. */
export function rawToDisplay(k: string, raw: number): number {
  const f = field(k);
  const base = BY_KEY.get(k) ?? f;
  const v = scaleRaw(base, raw);
  return base.dim ? toDisplay(base.dim, v) : v;
}


/** Display name: translated for the common and known values, `MESSAGE.field` for other raw ones. */
export function fieldLabel(t: TFunction, k: string): string {
  if (isMav(k)) field(k); // registers a known raw field
  const f = BY_KEY.get(k);
  if (f?.label) return t(f.label[0], { ...f.label[1] });
  return isMav(k) ? k.slice(MAV.length) : t(`field.${k}`);
}

/** Whether a key has a proper name (a raw field we know, or not raw at all). */
export const hasName = (k: string) => !isMav(k) || !!knownMav(k.slice(MAV.length));

/** Format a value; raw fields show integers as integers and keep ~4 significant digits. */
export function fmtValue(v: number, decimals: number, wrap = false): string {
  if (!isFinite(v)) return "—";
  // A compass angle of 359.7° rounds to 0°, not 360°.
  if (wrap && decimals >= 0 && Number(v.toFixed(decimals)) >= 360) return fixed(0, decimals);
  if (decimals >= 0) return fixed(v, decimals);
  if (Number.isInteger(v)) return String(v);
  const a = Math.abs(v);
  return a >= 1000 ? fixed(v, 0) : a >= 100 ? fixed(v, 1) : a >= 1 ? fixed(v, 2) : String(+v.toPrecision(3));
}

/** A starting dial/bar range around a raw field's current value. */
export function guessRange(v: number): { min: number; max: number } {
  if (!isFinite(v) || v === 0) return { min: 0, max: 100 };
  const nice = (x: number) => {
    const p = 10 ** Math.floor(Math.log10(x));
    const m = x / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
  };
  // RC/servo PWM is common enough to deserve its usual range.
  if (Number.isInteger(v) && v >= 800 && v <= 2200) return { min: 1000, max: 2000 };
  const top = nice(Math.abs(v) * 2);
  return v > 0 ? { min: 0, max: top } : { min: -top, max: top };
}

/**
 * The scale a dial or bar on a raw field starts with, from its raw value now
 * and in the unit it is shown in. A field we know the range of keeps that one
 * (nothing set) while the value is inside it: ArduPilot without a cell monitor
 * sends the whole pack's voltage as cell 1.
 */
export function startRange(k: string, raw: number): { min?: number; max?: number } {
  const v = rawToDisplay(k, raw);
  const known = knownMav(k.slice(MAV.length));
  const f = field(k);
  if (known && (known.max !== undefined || known.unit === "%") && !(v < f.min || v > f.max)) return { min: undefined, max: undefined };
  return guessRange(v);
}

export type Level = "ok" | "warn" | "crit";

/** Colour level of a value against thresholds; `bad` decides the direction. */
export function level(v: number, bad: Field["bad"], warn?: number, crit?: number): Level {
  if (!isFinite(v) || bad === "none") return "ok";
  const over = (x?: number) => x !== undefined && (bad === "high" ? v >= x : bad === "low" ? v <= x : Math.abs(v) >= x);
  if (over(crit)) return "crit";
  if (over(warn)) return "warn";
  return "ok";
}
