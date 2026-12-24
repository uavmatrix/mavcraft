// Synthetic vision: the map draped over terrain, seen from the vehicle, behind
// the HUD (when there is no video) or as a camera view of its own. Settings and
// the small pure helpers around it: where the camera looks (vehicle attitude
// plus a fixed, servo-driven or gimbal tilt) and its field of view.
import { definePrefs } from "./prefs";
import { hudScale as designScale } from "./hudLayout";

/** The terrain view as a "stream": shown in the main video panel or a tile like a camera. */
export const SYNTH_VIEW = "synthetic:terrain";
export const isSynthView = (url: string) => url.startsWith("synthetic:");

export type TiltSource = "fixed" | "servo" | "gimbal";
export const TILT_SOURCES: TiltSource[] = ["fixed", "servo", "gimbal"];

export const useSynth = definePrefs("synthView", {
  /** Draw the terrain behind the HUD wherever the HUD has no video under it. */
  behindHud: true,
  /** Terrain camera view: horizontal field of view in degrees; 0 = match the HUD's pitch ladder. */
  fov: 0,
  /** Where the camera's tilt comes from. */
  tiltSource: "fixed" as TiltSource,
  /** Terrain camera view: fixed tilt in degrees, relative to the nose (negative looks down). */
  tilt: 0,
  /** Servo output (1-based) that drives a tilt servo. */
  servo: 9,
  pwmLow: 1000,
  pwmHigh: 2000,
  /** Tilt (degrees) at the low and high PWM. */
  tiltAtLow: -90,
  tiltAtHigh: 0,
  /** Mission path and pins in the view. */
  mission: true,
  /** Other vehicles and ADS-B traffic in the view. */
  traffic: true,
});

export type SynthPrefs = ReturnType<typeof useSynth.getState>;

/** The HUD's pitch-ladder scale: pixels per degree at a canvas size (see Hud.tsx). */
export function hudScale(w: number, h: number): { s: number; pxPerDeg: number; horizonDy: number } {
  const s = designScale(w, h);
  return { s, pxPerDeg: 5.2 * s, horizonDy: 8 * s };
}

/**
 * How to lay the terrain view out under a HUD of size w × h so its horizon sits
 * on the HUD's: the view is made `extra` pixels taller (its centre moves down
 * to the HUD's horizon) and gets this vertical field of view in degrees. Its
 * focal length equals the HUD's pixels per radian, so the two scales agree at
 * the centre; hudPitch() takes care of the rest.
 */
export function matchHud(w: number, h: number): { extra: number; vfov: number } {
  const { pxPerDeg, horizonDy } = hudScale(w, h);
  if (!(pxPerDeg > 0)) return { extra: 0, vfov: 60 };
  const extra = 2 * horizonDy;
  const f = (pxPerDeg * 180) / Math.PI;
  return { extra, vfov: (2 * Math.atan((h + extra) / 2 / f) * 180) / Math.PI };
}

/**
 * The HUD's pitch ladder is linear in degrees (horizon f·θ from the centre);
 * a perspective camera puts it at f·tan(θ). Pitching the terrain camera by
 * atan(θ) instead puts its horizon exactly on the HUD's at any pitch and roll.
 * Radians in, radians out.
 */
export const hudPitch = (pitchRad: number) => Math.atan(pitchRad);

/** Vertical field of view (degrees) for a horizontal one at an aspect ratio w / h. */
export function vfovOf(hfov: number, aspect: number): number {
  const r = (Math.min(170, Math.max(1, hfov)) * Math.PI) / 360;
  return (2 * Math.atan(Math.tan(r) / Math.max(0.01, aspect)) * 180) / Math.PI;
}

/** Tilt in degrees from a servo PWM, by the two calibration points. Null with no signal. */
export function servoTilt(pwm: number | undefined, p: Pick<SynthPrefs, "pwmLow" | "pwmHigh" | "tiltAtLow" | "tiltAtHigh">): number | null {
  if (!pwm || pwm < 500 || pwm > 2600 || p.pwmHigh === p.pwmLow) return null;
  const lo = Math.min(p.pwmLow, p.pwmHigh);
  const hi = Math.max(p.pwmLow, p.pwmHigh);
  const v = Math.min(hi, Math.max(lo, pwm));
  const f = (v - p.pwmLow) / (p.pwmHigh - p.pwmLow);
  return p.tiltAtLow + f * (p.tiltAtHigh - p.tiltAtLow);
}

export type Vec3 = [number, number, number];

/**
 * Where the camera looks, in east-north-up: its forward and up axes.
 * The vehicle's attitude (yaw ψ, pitch θ, roll φ; aerospace order) carries a
 * camera tilted by `tilt` about the vehicle's right wing. A stabilised camera
 * (a gimbal) ignores roll and pitch: it keeps the horizon level and its own
 * pitch relative to the horizon, and turns `yawOffset` from the nose.
 */
export function cameraAxes(yawDeg: number, pitchRad: number, rollRad: number, tiltDeg: number, stabilised = false, yawOffsetDeg = 0): { forward: Vec3; up: Vec3 } {
  const D = Math.PI / 180;
  const psi = (yawDeg + (stabilised ? yawOffsetDeg : 0)) * D;
  const th = stabilised ? 0 : pitchRad;
  const ph = stabilised ? 0 : rollRad;
  const tc = tiltDeg * D;
  const [cps, sps, cth, sth, cph, sph] = [Math.cos(psi), Math.sin(psi), Math.cos(th), Math.sin(th), Math.cos(ph), Math.sin(ph)];
  // Body to NED: R = Rz(ψ) Ry(θ) Rx(φ).
  const R = [
    [cps * cth, cps * sth * sph - sps * cph, cps * sth * cph + sps * sph],
    [sps * cth, sps * sth * sph + cps * cph, sps * sth * cph - cps * sph],
    [-sth, cth * sph, cth * cph],
  ];
  // Camera axes in the body, tilted about the body y axis (pitch up positive).
  const ct = Math.cos(tc);
  const st = Math.sin(tc);
  const fBody: Vec3 = [ct, 0, -st];
  const uBody: Vec3 = [-st, 0, -ct]; // camera up = body -z, tilted the same way
  const mul = (v: Vec3): Vec3 => [R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2], R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2], R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2]];
  const f = mul(fBody);
  const u = mul(uBody);
  // NED → ENU.
  return { forward: [f[1], f[0], -f[2]], up: [u[1], u[0], -u[2]] };
}
