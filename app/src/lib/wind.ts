// The vehicle's wind estimate (WIND on ArduPilot, WIND_COV on PX4) as the HUD
// and the map show it. Telemetry carries the direction the wind blows from,
// like a weather report; the arrows point where it blows to.
import { toDisplay, unitOf, type UnitPrefs, prefs } from "./units";
import { isolate } from "./bidi";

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
  return isolate(`${String(Math.round(from) % 360).padStart(3, "0")}°`);
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const overlaps = (a: Box, b: Box, pad = 2) => a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;

/** Size of the map arrow's box, px. */
export const ARROW_PX = 18;

/**
 * Where the map's wind arrow and speed chip sit around the vehicle icon, px
 * from its centre (screen y down), on the side the wind comes from. They move
 * further out along that side until they clear everything in `avoid` (the
 * vehicle's label, the "No GPS" note under its icon).
 * `text` is the chip's size; with `calm` there is no arrow and the chip takes its place.
 */
export function windSpots(from: number, iconR: number, text: { w: number; h: number }, calm: boolean, avoid?: Box | readonly (Box | null)[] | null): { arrow: [number, number]; text: [number, number] } {
  const a = (from * Math.PI) / 180;
  const at = (r: number): [number, number] => [Math.round(Math.sin(a) * r), Math.round(-Math.cos(a) * r)];
  const half = text.w / 2;
  // The chip's far edge from the centre along the ray, so it never sits on the icon.
  const reach = Math.abs(Math.sin(a)) * half + Math.abs(Math.cos(a)) * (text.h / 2);
  const boxes = (Array.isArray(avoid) ? avoid : [avoid]).filter((b): b is Box => !!b);
  let spots = { arrow: at(0), text: at(0) };
  for (let extra = 0; extra <= 80; extra += 4) {
    const ar = iconR + 15 + extra;
    spots = calm ? { arrow: at(ar), text: at(iconR + 4 + reach + extra) } : { arrow: at(ar), text: at(ar + ARROW_PX / 2 + 3 + reach) };
    if (!boxes.length) break;
    const tb: Box = { x: spots.text[0] - half, y: spots.text[1] - text.h / 2, w: text.w, h: text.h };
    const ab: Box = { x: spots.arrow[0] - ARROW_PX / 2, y: spots.arrow[1] - ARROW_PX / 2, w: ARROW_PX, h: ARROW_PX };
    if (boxes.every((b) => !overlaps(tb, b) && (calm || !overlaps(ab, b)))) break;
  }
  return spots;
}
