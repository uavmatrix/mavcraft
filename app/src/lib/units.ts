// Display units. Everything inside the app stays SI (metres, m/s); values are
// converted only where they are shown or typed.
import { isolate } from "./bidi";
import { definePrefs } from "./prefs";

export type DistUnit = "m" | "ft";
export type SpeedUnit = "m/s" | "km/h" | "mph" | "kn";
export type VSpeedUnit = "m/s" | "ft/min";
export type TempUnit = "C" | "F";
/** What a value measures: decides which unit it is shown in. */
export type Dim = "dist" | "alt" | "speed" | "vspeed" | "temp";

export interface UnitPrefs {
  /** Horizontal distances: home, waypoints, legs, map scale. */
  dist: DistUnit;
  /** Altitudes and heights. */
  alt: DistUnit;
  /** Air and ground speed. */
  speed: SpeedUnit;
  /** Climb rate. */
  vspeed: VSpeedUnit;
  temp: TempUnit;
}

export const UNIT_PRESETS: Record<"metric" | "imperial" | "aviation", UnitPrefs> = {
  metric: { dist: "m", alt: "m", speed: "m/s", vspeed: "m/s", temp: "C" },
  imperial: { dist: "ft", alt: "ft", speed: "mph", vspeed: "ft/min", temp: "F" },
  aviation: { dist: "m", alt: "ft", speed: "kn", vspeed: "ft/min", temp: "C" },
};

export const useUnits = definePrefs<UnitPrefs>("units", UNIT_PRESETS.metric);

/** Changes with any unit: `useUnits(unitsSig)` redraws a component that shows values of every kind. */
export const unitsSig = (u: UnitPrefs) => `${u.dist}${u.alt}${u.speed}${u.vspeed}${u.temp}`;

export const UNIT_CHOICES = {
  dist: ["m", "ft"],
  alt: ["m", "ft"],
  speed: ["m/s", "km/h", "mph", "kn"],
  vspeed: ["m/s", "ft/min"],
  temp: ["C", "F"],
} as const;

const FT = 0.3048;
/** SI value times this = display value (temperature is handled apart). */
const FACTOR: Record<string, number> = {
  m: 1,
  ft: 1 / FT,
  "m/s": 1,
  "km/h": 3.6,
  mph: 3600 / 1609.344,
  kn: 3600 / 1852,
  "ft/min": 60 / FT,
};

export function prefs(): UnitPrefs {
  const s = useUnits.getState();
  return { dist: s.dist, alt: s.alt, speed: s.speed, vspeed: s.vspeed, temp: s.temp };
}

/** The unit a dimension is shown in now. */
export function unitOf(dim: Dim, u: UnitPrefs = prefs()): string {
  return dim === "temp" ? isolate(u.temp === "F" ? "°F" : "°C") : u[dim];
}

/** SI value to the display unit of `dim`. */
export function toDisplay(dim: Dim, v: number, u: UnitPrefs = prefs()): number {
  if (dim === "temp") return u.temp === "F" ? (v * 9) / 5 + 32 : v;
  return v * FACTOR[u[dim]];
}

/** What a number field shows: no trailing zeros, and empty for a value that isn't set. */
export function fieldText(v: number | null, digits: number): string {
  return v === null || !Number.isFinite(v) ? "" : String(+v.toFixed(digits));
}

/** A typed display value back to SI. */
export function fromDisplay(dim: Dim, v: number, u: UnitPrefs = prefs()): number {
  if (dim === "temp") return u.temp === "F" ? ((v - 32) * 5) / 9 : v;
  return v / FACTOR[u[dim]];
}

/** "12.3" in the display unit, without the unit. */
/** `v.toFixed(d)` without the minus of a value that rounds to zero: "0.0", never "-0.0". */
export function fixed(v: number, d: number): string {
  const s = v.toFixed(d);
  return s.startsWith("-") && Number(s) === 0 ? s.slice(1) : s;
}

/** `fixed` with a "+" in front of a value that is above zero once rounded: "+1.2", "0.0", "-1.2". */
export function signedFixed(v: number, d: number): string {
  const s = fixed(v, d);
  return Number(s) > 0 ? `+${s}` : s;
}

export function fmtNum(dim: Dim, v: number, decimals = 1, u: UnitPrefs = prefs()): string {
  if (!isFinite(v)) return "—";
  // ft/min is big; decimals add noise.
  const d = dim === "vspeed" && u.vspeed === "ft/min" ? 0 : decimals;
  return fixed(toDisplay(dim, v, u), d);
}

/** "12.3 m/s". */
export function fmtUnit(dim: Dim, v: number, decimals = 1, u: UnitPrefs = prefs()): string {
  return isolate(`${fmtNum(dim, v, decimals, u)} ${unitOf(dim, u)}`);
}

/**
 * A height with its unit, for text: "30 m", "98 ft", "2.5 m". Whole numbers
 * from 10 up; one decimal below that, without a trailing ".0".
 */
export function fmtAlt(m: number, u: UnitPrefs = prefs()): string {
  if (!isFinite(m)) return "—";
  const v = toDisplay("alt", m, u);
  const s = Math.abs(v) >= 10 ? fixed(v, 0) : fixed(v, 1).replace(/\.0$/, "");
  return isolate(`${s} ${unitOf("alt", u)}`);
}

/** A horizontal distance with a sensible larger unit past 1 km or 1 mile. */
export function fmtDist(m: number, u: UnitPrefs = prefs()): string {
  if (!isFinite(m)) return "—";
  if (u.dist === "ft") {
    const ft = m / FT;
    return isolate(Math.abs(ft) >= 5280 ? `${(m / 1609.344).toFixed(2)} mi` : `${fixed(ft, 0)} ft`);
  }
  // A cross-track error is below zero on one side of the line.
  return isolate(Math.abs(m) >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${fixed(m, 0)} m`);
}

/** Which preset the prefs match, if any. */
export function presetOf(u: UnitPrefs): keyof typeof UNIT_PRESETS | null {
  for (const [k, p] of Object.entries(UNIT_PRESETS)) {
    if ((Object.keys(p) as (keyof UnitPrefs)[]).every((x) => p[x] === u[x])) return k as keyof typeof UNIT_PRESETS;
  }
  return null;
}
