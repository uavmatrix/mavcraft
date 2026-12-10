// The vehicle's wind estimate (WIND on ArduPilot, WIND_COV on PX4) as the HUD
// and the map show it. Telemetry carries the direction the wind blows from,
// like a weather report; the arrows point where it blows to.
import { toDisplay, unitOf, type UnitPrefs, prefs } from "./units";

/** Below this the direction is noise: the arrow is hidden and "calm" is shown. */
export const CALM_MS = 0.3;

export interface WindSource {
  has_wind: boolean;
  wind_dir: number;
  wind_speed: number;
}

/** A wind estimate worth drawing, or null. */
export function windOf(t: WindSource | null | undefined): { from: number; speed: number } | null {
  if (!t || !t.has_wind || !Number.isFinite(t.wind_speed) || !Number.isFinite(t.wind_dir)) return null;
  return { from: ((t.wind_dir % 360) + 360) % 360, speed: Math.max(0, t.wind_speed) };
}

/** Bearing the wind blows to, degrees 0..360. */
export function windTo(from: number): number {
  return (((from + 180) % 360) + 360) % 360;
}

/**
 * The arrow's angle on a nose-up display (the HUD): 0 points up, a tailwind;
 * 180 points down, a headwind.
 */
export function windRelative(from: number, heading: number): number {
  return (((windTo(from) - heading) % 360) + 360) % 360;
}

/** The speed in the user's unit with its unit: "4.2 m/s", "15 km/h", "8.2 kn". */
export function fmtWindSpeed(ms: number, u: UnitPrefs = prefs()): string {
  const v = toDisplay("speed", ms, u);
  // km/h already has the resolution a wind estimate deserves.
  return `${v.toFixed(u.speed === "km/h" ? 0 : 1)} ${unitOf("speed", u)}`;
}

/** "270°", the direction it comes from, three digits like a METAR. */
export function fmtWindFrom(from: number): string {
  return `${String(Math.round(from) % 360).padStart(3, "0")}°`;
}
