// Plane and QuadPlane setup rules for the setup wizard and the Setup pages.
// Every rule here comes from ArduPilot's own sources, never from memory:
//   - ArduPlane source (Plane-4.6.2 and master, Dec 2026): quadplane.cpp
//     (supported Q_FRAME_CLASS values, "set TAILSIT_ENABLE 0 or TILT_ENABLE 0"
//     boot error), AP_Arming_Plane (SCHED_LOOP_RATE >= 100), Parameters.cpp
//     (SCHED_LOOP_RATE defaults to 300 once Q_ENABLE is on; RTL_ALTITUDE in m,
//     ALT_HOLD_RTL in cm before 4.5), tailsitter.cpp / tiltrotor.cpp (what boot
//     turns on by itself), mode.h (Quicktune runs in QHOVER, QLOITER, GUIDED).
//   - AP_Motors (AP_MotorsMulticopter.cpp, Thrust_Linearization): the motor
//     arming checks, and digital outputs (DShot) always using 1000-2000 µs.
//   - SRV_Channel.cpp: the default servo travel 1100/1500/1900.
//   - ArduPilot wiki: quadplane-vtol-tuning-process (first-flight values
//     Q_A_THR_MIX_MAN 0.1, Q_M_THST_HOVER 0.25), quicktune (QWIK_*, RCx_OPTION
//     181), quadplane-parameters (300 Hz loop rate).
//   - ArduPilot Methodic Configurator (plane servo setup): the 1400-1600 µs safe
//     travel for the first power-up, and which motor functions must not share
//     an output.
import type { Firmware, VehicleClass } from "./core";

type Params = Record<string, { value: number } | undefined>;

const val = (p: Params, n: string) => p[n]?.value;

/** ArduPlane firmware with its VTOL lift motors switched on. */
export function isQuadPlane(fw: Firmware | null | undefined, cls: VehicleClass | null | undefined, p: Params): boolean {
  return fw === "ardupilot" && cls === "plane" && (val(p, "Q_ENABLE") ?? 0) > 0;
}

/** An ArduPlane that hasn't switched VTOL on: the wizard asks whether it takes off vertically. */
export function asksVtol(fw: Firmware | null | undefined, cls: VehicleClass | null | undefined, p: Params): boolean {
  return fw === "ardupilot" && cls === "plane" && val(p, "Q_ENABLE") === 0;
}

/** Q_FRAME_CLASS values QuadPlane::setup() accepts. Anything else (0
 *  Undefined, 12 DodecaHexa, which the parameter docs still list) stops the
 *  autopilot at boot with "Unsupported Q_FRAME_CLASS". 15 and 17 (scripting
 *  matrix) need a Lua script, so they aren't offered here. */
export const QUADPLANE_FRAME_CLASSES = [1, 2, 3, 4, 5, 7, 10, 14];
/** Q_FRAME_CLASS 10: Single/Dual, a tailsitter or a bicopter. */
export const SINGLE_DUAL = 10;

// ---------------------------------------------------------------- servo outputs

/** Control surface functions (SRV_Channel): flap, flap auto, aileron, elevator,
 *  rudder, differential spoilers 1 and 2 (16, 17, 86, 87), flaperons, elevons, V-tail. */
export const SURFACE_FUNCTIONS = [2, 3, 4, 16, 17, 19, 21, 24, 25, 77, 78, 79, 80, 86, 87];
/** Tilt servo functions: tilt motors front (41), rear (45), rear left/right (46, 47), front left/right (75, 76). */
export const TILT_FUNCTIONS = [41, 45, 46, 47, 75, 76];
/** Functions that drive one motor each, so two outputs on one is a mistake:
 *  Motor 1-8 (33-40), Motor 9-12 (82-85), Motor 13-32 (160-179), boost
 *  throttle (81), throttle left/right (73, 74). Plain Throttle (70) may drive
 *  two engines on a twin, so it isn't listed. */
export function isSingleMotorFunction(fn: number): boolean {
  return (fn >= 33 && fn <= 40) || (fn >= 82 && fn <= 85) || (fn >= 160 && fn <= 179) || fn === 81 || fn === 73 || fn === 74;
}

/** Outputs (1-based) that have a SERVOn_FUNCTION parameter. */
export function outputs(p: Params): number[] {
  const out: number[] = [];
  for (let n = 1; n <= 32; n++) if (p[`SERVO${n}_FUNCTION`] !== undefined) out.push(n);
  return out;
}

/** Each single-motor function set on more than one output, with those outputs. */
export function duplicateMotors(p: Params): { fn: number; outs: number[] }[] {
  const by = new Map<number, number[]>();
  for (const n of outputs(p)) {
    const fn = val(p, `SERVO${n}_FUNCTION`)!;
    if (!isSingleMotorFunction(fn)) continue;
    by.set(fn, [...(by.get(fn) ?? []), n]);
  }
  return [...by.entries()].filter(([, outs]) => outs.length > 1).map(([fn, outs]) => ({ fn, outs })).sort((a, b) => a.fn - b.fn);
}

/** Travel for control surfaces on the first power-up, so a wrong trim or
 *  direction can't drive a servo into its end stop. */
export const SAFE_TRAVEL = { min: 1400, trim: 1500, max: 1600 };
/** ArduPilot's default servo travel (SRV_Channel.cpp). */
export const DEFAULT_TRAVEL = { min: 1100, trim: 1500, max: 1900 };

/** The writes that put every control surface output on `travel`: only the values that differ. */
export function travelWrites(p: Params, travel: { min: number; trim: number; max: number }): [string, number][] {
  const out: [string, number][] = [];
  for (const n of outputs(p)) {
    if (!SURFACE_FUNCTIONS.includes(val(p, `SERVO${n}_FUNCTION`)!)) continue;
    for (const [k, v] of [
      ["MIN", travel.min],
      ["TRIM", travel.trim],
      ["MAX", travel.max],
    ] as const) {
      const name = `SERVO${n}_${k}`;
      if (p[name] !== undefined && val(p, name) !== v) out.push([name, v]);
    }
  }
  return out;
}

/** Control surface outputs, for the count on the safe-travel button. */
export function surfaceOutputs(p: Params): number[] {
  return outputs(p).filter((n) => SURFACE_FUNCTIONS.includes(val(p, `SERVO${n}_FUNCTION`)!));
}

export function tiltServoOutputs(p: Params): number[] {
  return outputs(p).filter((n) => TILT_FUNCTIONS.includes(val(p, `SERVO${n}_FUNCTION`)!));
}

/** What the QuadPlane's tilt / tailsitter settings need, as one issue at a time (most serious first). */
export type VtolIssue =
  /** Q_TAILSIT_ENABLE and Q_TILT_ENABLE both on: ArduPlane stops at boot ("set TAILSIT_ENABLE 0 or TILT_ENABLE 0"). */
  | "bothOn"
  /** Q_FRAME_CLASS 10 (Single/Dual) can be a tailsitter or a bicopter tiltrotor: the user says which
   *  (also when tilt is on but Q_TILT_TYPE isn't Bicopter). */
  | "singleDualChoose"
  /** A tilt servo has an output but tilt rotors are off (no tailsitter). */
  | "tiltOff"
  /** Tilt rotors on, but no motor is marked as tilting (Q_TILT_MASK 0) and it isn't a bicopter. */
  | "tiltMaskEmpty";

export function vtolIssue(p: Params): VtolIssue | null {
  if (!((val(p, "Q_ENABLE") ?? 0) > 0)) return null;
  const tailsit = (val(p, "Q_TAILSIT_ENABLE") ?? 0) > 0;
  const tilt = (val(p, "Q_TILT_ENABLE") ?? 0) > 0;
  if (tailsit && tilt) return "bothOn";
  const singleDual = val(p, "Q_FRAME_CLASS") === SINGLE_DUAL;
  if (singleDual && !tailsit && !tilt) return "singleDualChoose";
  // A tilting Single/Dual frame is a bicopter (Q_TILT_TYPE 3); the type shows once tilt is on and read again.
  if (singleDual && tilt && p.Q_TILT_TYPE !== undefined && val(p, "Q_TILT_TYPE") !== 3) return "singleDualChoose";
  if (!tailsit && !tilt && tiltServoOutputs(p).length > 0) return "tiltOff";
  // Q_TILT_MASK and Q_TILT_TYPE are hidden until Q_TILT_ENABLE is on and the
  // parameters are read again, so an absent mask says nothing.
  const bicopter = val(p, "Q_TILT_TYPE") === 3;
  if (tilt && !bicopter && val(p, "Q_TILT_MASK") === 0) return "tiltMaskEmpty";
  return null;
}

/** The writes for "this Single/Dual frame is a tailsitter / a bicopter", only what differs.
 *  A tailsitter vectors with its tilt servos but is not a tiltrotor; a bicopter
 *  is a tiltrotor with Q_TILT_TYPE 3 and must not be a tailsitter. */
export function singleDualWrites(p: Params, kind: "tailsitter" | "bicopter"): [string, number][] {
  const want: [string, number][] =
    kind === "tailsitter"
      ? [
          ["Q_TILT_ENABLE", 0],
          ["Q_TAILSIT_ENABLE", 1],
        ]
      : [
          ["Q_TAILSIT_ENABLE", 0],
          ["Q_TILT_ENABLE", 1],
          ["Q_TILT_TYPE", 3],
        ];
  // Turn the other one off before turning this one on, so the two are never on together.
  // Q_TILT_TYPE is hidden until Q_TILT_ENABLE is on and the list is read again;
  // the caller writes it then (see needsTiltTypeAfterRead).
  return want.filter(([n, v]) => p[n] !== undefined && val(p, n) !== v);
}

/** Bicopter: Q_TILT_TYPE 3 still has to be written once tilt is on and the
 *  parameters are read again. Without it the next boot turns the tailsitter
 *  on as well (Tailsitter::setup, Single/Dual frame) and the plane won't arm. */
export function needsTiltTypeAfterRead(p: Params, kind: "tailsitter" | "bicopter"): boolean {
  return kind === "bicopter" && p.Q_TILT_TYPE === undefined;
}

/** Q_TILT_MASK bit n is Motor n+1, Motors 1-12. */
export function tiltMotors(mask: number): number[] {
  const out: number[] = [];
  for (let b = 0; b < 12; b++) if (mask & (1 << b)) out.push(b + 1);
  return out;
}

export function toggleTiltMotor(mask: number, motor: number): number {
  return mask ^ (1 << (motor - 1));
}

/** Lift motor numbers that have an output (Motor 1-8 = 33-40, 9-12 = 82-85). */
export function liftMotors(p: Params): number[] {
  const set = new Set<number>();
  for (const n of outputs(p)) {
    const fn = val(p, `SERVO${n}_FUNCTION`)!;
    if (fn >= 33 && fn <= 40) set.add(fn - 32);
    else if (fn >= 82 && fn <= 85) set.add(fn - 73);
  }
  return [...set].sort((a, b) => a - b);
}

/** Servo outputs need a look before the first power-up: a motor on two outputs, or a tilt / tailsitter mismatch. */
export function servosCheck(p: Params): boolean | undefined {
  if (duplicateMotors(p).length > 0) return false;
  const issue = vtolIssue(p);
  if (issue && issue !== "tiltMaskEmpty") return false;
  return undefined;
}

// ------------------------------------------------------------ motors and ESCs

/** ArduPlane's Q_M_PWM_TYPE values that are digital (DShot150-1200): the
 *  autopilot then always uses 1000-2000 µs whatever Q_M_PWM_MIN/MAX say. */
/** True for a DShot MOT_PWM_TYPE. Rover's list has an extra brushed type, so its
 *  DShot values are 5-8 (AP_MotorsUGV); Copter and QuadPlane's are 4-7. */
export const isDigitalPwmType = (v: number | undefined, cls?: VehicleClass | null) =>
  v !== undefined && (cls === "rover" || cls === "boat" ? v >= 5 && v <= 8 : v >= 4 && v <= 7);

/** The VTOL motor arming checks (AP_MotorsMulticopter::arming_checks) that the parameters alone can fail. */
export type EscIssue = "spinMinHigh" | "spinArmAboveMin" | "pwmRange";

export function escIssues(prefix: string, p: Params): EscIssue[] {
  const out: EscIssue[] = [];
  const spinMin = val(p, `${prefix}SPIN_MIN`);
  const spinArm = val(p, `${prefix}SPIN_ARM`);
  // ArduPilot builds with -fsingle-precision-constant, so its "> 0.3" compares
  // floats: 0.3 itself passes (Plane-4.6.2 SITL), 0.30001 fails.
  if (spinMin !== undefined && Math.fround(spinMin) > Math.fround(0.3)) out.push("spinMinHigh");
  if (spinMin !== undefined && spinArm !== undefined && spinArm > spinMin) out.push("spinArmAboveMin");
  const lo = val(p, `${prefix}PWM_MIN`);
  const hi = val(p, `${prefix}PWM_MAX`);
  // Digital outputs reset the range to 1000-2000 at boot, so only analog types can fail this.
  if (lo !== undefined && hi !== undefined && !isDigitalPwmType(val(p, `${prefix}PWM_TYPE`)) && (lo < 1 || lo >= hi)) out.push("pwmRange");
  return out;
}

/** The motor parameter prefix: MOT_ on a copter, Q_M_ on a QuadPlane. */
export function motorPrefix(p: Params): "MOT_" | "Q_M_" {
  return p.MOT_PWM_TYPE === undefined && p.Q_M_PWM_TYPE !== undefined ? "Q_M_" : "MOT_";
}

/** What the ESC page's calibration section offers. ArduCopter calibrates on the
 *  next power-up through ESC_CALIBRATION; a QuadPlane's lift motors through
 *  Q_ESC_CAL. ArduRover and plain ArduPlane have neither ("manual": the ESC
 *  is calibrated the way its manual says, from the transmitter). DShot needs none. */
export type EscCalKind = "dshot" | "quadplane" | "onBoot" | "manual";

export function escCalKind(p: Params, dshot: boolean): EscCalKind {
  if (dshot) return "dshot";
  if (motorPrefix(p) === "Q_M_") return "quadplane";
  return p.ESC_CALIBRATION !== undefined ? "onBoot" : "manual";
}

// ------------------------------------------------------------------ loop rate

/** ArduPlane refuses to arm a QuadPlane below 100 Hz; 300 is its QuadPlane default. */
export const LOOP_RATE_MIN = 100;
export const LOOP_RATE_VTOL = 300;

export function loopRateCheck(p: Params): boolean | undefined {
  const v = val(p, "SCHED_LOOP_RATE");
  return v === undefined ? undefined : v >= LOOP_RATE_MIN;
}

// --------------------------------------------------------------- first hover

/** Values the wiki asks for on the first flights of an untuned QuadPlane. */
export const FIRST_HOVER: [string, number][] = [
  ["Q_A_THR_MIX_MAN", 0.1],
  ["Q_M_THST_HOVER", 0.25],
];

export function firstHoverWrites(p: Params): [string, number][] {
  return FIRST_HOVER.filter(([n, v]) => p[n] !== undefined && Math.abs(val(p, n)! - v) > 1e-4);
}

// ----------------------------------------------------------------- quicktune

/** RCx_OPTION 181: the Quicktune switch. */
export const QUICKTUNE_OPTION = 181;

/** RC channels set to the Quicktune switch. */
export function quicktuneChannels(p: Params): number[] {
  const out: number[] = [];
  for (let n = 1; n <= 16; n++) if (val(p, `RC${n}_OPTION`) === QUICKTUNE_OPTION) out.push(n);
  return out;
}

// ---------------------------------------------------------------------- RTL

/** The RTL altitude parameter: RTL_ALTITUDE in metres (ArduPlane 4.5+), or ALT_HOLD_RTL in cm before. */
export function rtlParam(p: Params): { name: string; scale: number } | null {
  if (p.RTL_ALTITUDE !== undefined) return { name: "RTL_ALTITUDE", scale: 1 };
  if (p.ALT_HOLD_RTL !== undefined) return { name: "ALT_HOLD_RTL", scale: 0.01 };
  return null;
}
