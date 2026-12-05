// Angles wrap: +179° and -179° are 2° apart, not 358°. Anything that smooths
// or animates an angle has to step the short way round, or the display spins
// a full turn when the vehicle crosses ±180° (roll when inverted, heading
// through north).

/** `d` wrapped into [-180, 180) degrees. */
export function wrap180(d: number): number {
  return ((((d + 180) % 360) + 360) % 360) - 180;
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
