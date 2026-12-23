// Checking a plane's control surfaces on the bench: which way each one should
// move, what the autopilot reads from the sticks, and which trims are far off.
//
// Where the rules come from:
//   - ArduPilot wiki, guide-four-channel-plane: in FBWA the surfaces work
//     against a tilt of the airframe; with the stick they follow the pilot.
//   - ArduPlane Attitude.cpp: the rudder follows a roll through KFF_RDDRMIX.
//   - SRV_Channel.cpp / SRV_Channel_aux.cpp: the functions below.
//   - tiltrotor.cpp: tilt 0 (motors up) is a tilt servo's MIN and tilt 1
//     (forward) its MAX; a bicopter has "up" on TRIM. Disarmed, MANUAL tilts
//     forward and a Q mode tilts up.
//   - FAA Pilot's Handbook ch. 6: nose right on a V-tail is left surface up,
//     right surface down.
import { outputs } from "./planeSetup";

type Params = Record<string, { value: number } | undefined>;
const val = (p: Params, n: string) => p[n]?.value;

/** Surfaces a stick moves by itself: aileron, elevator, rudder, flaperons, elevons and V-tail. */
export const PRIMARY = [4, 19, 21, 24, 25, 77, 78, 79, 80];

export function primaryOutputs(p: Params): { n: number; fn: number }[] {
  return outputs(p)
    .map((n) => ({ n, fn: val(p, `SERVO${n}_FUNCTION`)! }))
    .filter((o) => PRIMARY.includes(o.fn));
}

/** Where the plane is asked to go: by the pilot's stick, or by FBWA levelling it. */
export type Command = "rollRight" | "rollLeft" | "pitchUp" | "pitchDown" | "yawRight" | "yawLeft";

/** What a surface does, by its trailing edge. `split` / `splitBack`: an aileron output, whose side
 *  isn't known: right one up and left one down, or the other way round. */
export type Move = "up" | "down" | "left" | "right" | "split" | "splitBack";

/** Which way the surface on function `fn` moves for a command, or null when it stays put. */
export function expectedMove(fn: number, c: Command): Move | null {
  const roll = c === "rollRight" ? 1 : c === "rollLeft" ? -1 : 0;
  const pitch = c === "pitchUp" ? 1 : c === "pitchDown" ? -1 : 0;
  const yaw = c === "yawRight" ? 1 : c === "yawLeft" ? -1 : 0;
  const ud = (s: number): Move | null => (s > 0 ? "up" : s < 0 ? "down" : null);
  switch (fn) {
    case 4:
      return roll > 0 ? "split" : roll < 0 ? "splitBack" : null;
    case 19:
      return ud(pitch);
    case 21:
      return yaw > 0 ? "right" : yaw < 0 ? "left" : null;
    // Left and right flaperon.
    case 24:
      return ud(-roll);
    case 25:
      return ud(roll);
    // Left and right elevon.
    case 77:
      return ud(pitch - roll);
    case 78:
      return ud(pitch + roll);
    // Left and right V-tail.
    case 79:
      return ud(pitch + yaw);
    case 80:
      return ud(pitch - yaw);
  }
  return null;
}

/** A tilt smaller than this (radians, about 12°) is not a test. */
const TILT = 0.2;

/** What FBWA does about the airframe being held tilted (radians): the opposite. Null while it is about level. */
export function levellingCommand(roll: number, pitch: number): Command | null {
  if (!isFinite(roll) || !isFinite(pitch) || Math.max(Math.abs(roll), Math.abs(pitch)) < TILT) return null;
  if (Math.abs(roll) >= Math.abs(pitch)) return roll > 0 ? "rollLeft" : "rollRight";
  return pitch > 0 ? "pitchDown" : "pitchUp";
}

/** In FBWA the rudder follows a roll correction only while KFF_RDDRMIX is above 0; V-tails too. */
export function levellingMove(fn: number, c: Command, mix: number): Move | null {
  const own = expectedMove(fn, c);
  if (own !== null || mix <= 0) return own;
  return c === "rollRight" ? expectedMove(fn, "yawRight") : c === "rollLeft" ? expectedMove(fn, "yawLeft") : null;
}

/** A plane with a rudder and no mix: it stays still when the airframe is rolled, which is no fault. */
export const rudderStays = (p: Params) => val(p, "KFF_RDDRMIX") === 0 && primaryOutputs(p).some((o) => o.fn === 21);

export type Axis = "roll" | "pitch" | "yaw";
export const AXES: Axis[] = ["roll", "pitch", "yaw"];
const RCMAP: Record<Axis, [string, number]> = { roll: ["RCMAP_ROLL", 1], pitch: ["RCMAP_PITCH", 2], yaw: ["RCMAP_YAW", 4] };

/** The RC channel of a stick. */
export const stickChannel = (p: Params, a: Axis) => val(p, RCMAP[a][0]) ?? RCMAP[a][1];

/**
 * What the autopilot reads from a stick now: the command, or null while it is
 * near the centre. A higher PWM is right or nose up, unless RCn_REVERSED.
 */
export function stickCommand(p: Params, a: Axis, pwm: number | undefined): Command | null {
  if (!pwm) return null;
  const ch = stickChannel(p, a);
  const trim = val(p, `RC${ch}_TRIM`) ?? 1500;
  const span = pwm > trim ? (val(p, `RC${ch}_MAX`) ?? 1900) - trim : trim - (val(p, `RC${ch}_MIN`) ?? 1100);
  if (span <= 0 || Math.abs(pwm - trim) < span * 0.3) return null;
  const plus = pwm > trim !== (val(p, `RC${ch}_REVERSED`) ?? 0) > 0;
  if (a === "roll") return plus ? "rollRight" : "rollLeft";
  if (a === "pitch") return plus ? "pitchUp" : "pitchDown";
  return plus ? "yawRight" : "yawLeft";
}

/** A trim further than this from the middle (µs) is better fixed on the linkage. */
export const TRIM_FAR = 50;

/** Surfaces whose trim is far from 1500 µs. */
export function farTrims(p: Params): { n: number; trim: number }[] {
  return primaryOutputs(p)
    .map(({ n }) => ({ n, trim: val(p, `SERVO${n}_TRIM`) ?? 1500 }))
    .filter((o) => Math.abs(o.trim - 1500) > TRIM_FAR);
}

/** Tilt rotors are on: their servos have their own end points to set. Older firmware has no switch, only Q_TILT_MASK. */
export const hasTilt = (p: Params) => (val(p, "Q_ENABLE") ?? 0) > 0 && (val(p, "Q_TILT_ENABLE") ?? val(p, "Q_TILT_MASK") ?? 0) > 0;

/** Q_TILT_TYPE 3: "up" is the servo's trim, not its end point. */
export const isBicopter = (p: Params) => val(p, "Q_TILT_TYPE") === 3;

// ---------------------------------------------------------------- autotune

/** RCx_OPTION 107: autotune from a switch, in any stabilised mode. */
export const AUTOTUNE_OPTION = 107;
/** ArduPlane's AUTOTUNE mode number, in FLTMODE1..6. */
export const AUTOTUNE_MODE = 8;

/** Where the pilot can start AUTOTUNE: mode switch positions (1-6) and RC switches. */
export function autotuneStarts(p: Params): { slots: number[]; channels: number[] } {
  // ArduPlane has no mode switch when FLTMODE_CH is 0 (or 16 and up).
  const ch = val(p, "FLTMODE_CH") ?? 8;
  const slots = [1, 2, 3, 4, 5, 6].filter((n) => ch > 0 && ch < 16 && val(p, `FLTMODE${n}`) === AUTOTUNE_MODE);
  const channels = Array.from({ length: 16 }, (_, i) => i + 1).filter((n) => val(p, `RC${n}_OPTION`) === AUTOTUNE_OPTION);
  return { slots, channels };
}

/** AUTOTUNE never learns below this airspeed (m/s): AIRSPEED_MIN from 4.5, ARSPD_FBW_MIN before. */
export const minAirspeed = (p: Params) => val(p, "AIRSPEED_MIN") ?? val(p, "ARSPD_FBW_MIN");
