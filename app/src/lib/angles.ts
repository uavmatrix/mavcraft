// Angles wrap: +179° and -179° are 2° apart, not 358°. Anything that smooths
// or animates an angle has to step the short way round, or the display spins
// a full turn when the vehicle crosses ±180° (roll when inverted, heading
// through north).

/** `d` wrapped into [-180, 180) degrees. */
export function wrap180(d: number): number {
  return ((((d + 180) % 360) + 360) % 360) - 180;
}

/** `d` wrapped into [0, 360) degrees: a compass heading, as the HUD shows it. */
export function wrap360(d: number): number {
  const v = ((d % 360) + 360) % 360;
  return v === 360 ? 0 : v;
}

/**
 * Where a 0..360 trace from `a` to `b` crosses north: `frac` of the way
 * along, leaving at `out` (360 or 0) and coming back at `in`. Null when it
 * does not: a change of 180° or less is drawn straight (90° → 270° is a turn
 * either way, 350° → 360° is just north), only a bigger jump is a wrap.
 */
export function wrapCrossing(a: number, b: number): { frac: number; out: number; in: number } | null {
  if (Math.abs(b - a) <= 180) return null;
  // Degrees travelled the short way, through north (0 for 0° ↔ 360°).
  if (a > b) {
    const d = 360 - a + b;
    return { frac: d > 0 ? (360 - a) / d : 0, out: 360, in: 0 };
  }
  const d = a + 360 - b;
  return { frac: d > 0 ? a / d : 0, out: 0, in: 360 };
}

/** Log fields that hold a 0..360 compass angle (ArduPilot ATT.Yaw, GPS.GCrs, NTUN.NavBrg...). */
const COMPASS_LOG_FIELD = /^(des)?yaw$|^(gcrs|hdg|heading|crs|course|navbrg|targbrg|brg)$/i;

/** Whether a log graph should break this field's line where it wraps past north. */
export function isCompassLogField(field: string): boolean {
  return COMPASS_LOG_FIELD.test(field.replace(/\[\d+\]$/, ""));
}

/** `wrapCrossing` for a log trace: only between two values on the 0..360 compass. */
export function logWrapCrossing(a: number, b: number) {
  return a >= 0 && a <= 360 && b >= 0 && b <= 360 ? wrapCrossing(a, b) : null;
}

/** `r` wrapped into [-π, π) radians. */
export function wrapPi(r: number): number {
  const t = 2 * Math.PI;
  return ((((r + Math.PI) % t) + t) % t) - Math.PI;
}

/** Moves `cur` a fraction `k` towards `target` the short way round, in radians. Result in [-π, π). */
export function approachRad(cur: number, target: number, k: number): number {
  return wrapPi(cur + wrapPi(target - cur) * k);
}

/** Moves `cur` a fraction `k` towards `target` the short way round, in degrees. Result in [0, 360). */
export function approachDeg360(cur: number, target: number, k: number): number {
  const v = cur + wrap180(target - cur) * k;
  return ((v % 360) + 360) % 360;
}

/**
 * For CSS `rotate()` with a transition: the angle equal to `next` (mod 360)
 * that is closest to `prev`. The value is not kept in [0, 360), so the
 * browser always animates the short way.
 */
export function unwrapDeg(prev: number, next: number): number {
  return prev + wrap180(next - prev);
}
