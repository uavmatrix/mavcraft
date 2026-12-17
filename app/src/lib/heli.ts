// Traditional helicopter setup (ArduCopter heli firmware): swashplate,
// collective range, rotor speed controller and tail. Pure helpers here
// (tested); the pages are in views/setup/heli/.
//
// The rules follow ArduPilot's own heli code (AP_MotorsHeli*, 4.6): the
// swashplate mixers, which outputs each part drives, and the heli arming
// checks, so the page says what the vehicle will refuse before it does.
import type { Firmware } from "./core";

type Params = Record<string, { value: number } | undefined>;

export const HELI_PAGES = ["heliSwash", "heliRotor", "heliTail"] as const;
export type HeliPage = (typeof HELI_PAGES)[number];

/** Single rotor, dual rotor (tandem, transverse, coaxial) or HeliQuad. */
export type HeliFrame = "single" | "dual" | "quad";

const has = (p: Params, n: string) => p[n] !== undefined;
const val = (p: Params, n: string, d = 0) => p[n]?.value ?? d;

/**
 * Which heli this is, from the parameters only heli firmware has. Null for
 * anything else (multicopters never have H_RSC_MODE).
 */
export function heliFrame(fw: Firmware | null | undefined, p: Params): HeliFrame | null {
  if (fw !== "ardupilot" || !has(p, "H_RSC_MODE")) return null;
  if (has(p, "H_SW2_TYPE") || has(p, "H_DUAL_MODE")) return "dual";
  if (has(p, "H_SW_TYPE")) return "single";
  return "quad";
}

/** MAV_TYPE_HELICOPTER: what a heli says in its HEARTBEAT before its parameters load. */
const MAV_TYPE_HELICOPTER = 4;

/**
 * Copter modes a traditional heli can't fly: heli firmware refuses Throw
 * and Flip (ModeThrow/ModeFlip init fail on HELI_FRAME) and doesn't build
 * Sport (4.6). They stay in the core's Copter table, so the mode pickers
 * drop them here.
 */
export const HELI_NO_MODES: ReadonlySet<string> = new Set(["THROW", "FLIP", "SPORT"]);

/** Whether this is ArduCopter heli firmware: from its parameters, or its HEARTBEAT type until they load. */
export function isHeli(fw: Firmware | null | undefined, mavType: number | null | undefined, p: Params): boolean {
  return heliFrame(fw, p) !== null || (fw === "ardupilot" && mavType === MAV_TYPE_HELICOPTER);
}

/** The modes to offer the pilot: all of them, less the ones a heli can't fly. */
export function pilotModes<M extends { name: string }>(modes: M[], heli: boolean): M[] {
  return heli ? modes.filter((m) => !HELI_NO_MODES.has(m.name)) : modes;
}

/**
 * Whether one command can arm the vehicle and take off (or start a mission).
 * Not on a traditional helicopter: ArduCopter refuses to arm while the RC
 * motor interlock switch is on ("Motor Interlock Enabled"), and won't lift
 * off until it is switched on and the rotor has run up to speed. The app
 * doesn't drive the interlock itself; the pilot's switch does.
 */
export function armsAndTakesOffInOneStep(fw: Firmware | null | undefined, mavType: number | null | undefined, p: Params): boolean {
  return !isHeli(fw, mavType, p);
}

/** RCn_OPTION for the motor interlock switch. */
const AUX_MOTOR_INTERLOCK = 32;
/** RC_OPTIONS bit that makes switches honour RCn_REVERSED. */
const ALLOW_SWITCH_REV = 1 << 7;

/**
 * Where a heli's motor interlock switch is, from the RC input ArduCopter
 * reads: "on" lets the rotor run up (the switch in its middle or high
 * position, as ArduCopter reads a 3-position switch: below 1200 µs is low).
 * Null when it can't be told: not a heli, no RC channel set to the
 * interlock, no RC signal on it, or rotor speed control in passthrough
 * (H_RSC_MODE 1), where the throttle channel decides.
 */
export function interlock(fw: Firmware | null | undefined, mavType: number | null | undefined, p: Params, rc: readonly number[] | null | undefined): { ch: number; on: boolean } | null {
  if (!isHeli(fw, mavType, p) || val(p, "H_RSC_MODE") === 1) return null;
  for (let ch = 1; ch <= 16; ch++) {
    if (p[`RC${ch}_OPTION`]?.value !== AUX_MOTOR_INTERLOCK) continue;
    const pwm = rc?.[ch - 1] ?? 0;
    // ArduCopter ignores a switch outside 800..2200 µs (no signal).
    if (pwm <= 800 || pwm >= 2200) return null;
    const reversed = val(p, `RC${ch}_REVERSED`) === 1 && (val(p, "RC_OPTIONS") & ALLOW_SWITCH_REV) !== 0;
    const low = pwm < 1200;
    return { ch, on: reversed ? pwm <= 1800 : !low };
  }
  return null;
}

export function heliPageApplies(page: HeliPage, fw: Firmware | null | undefined, p: Params): boolean {
  const f = heliFrame(fw, p);
  if (!f) return false;
  switch (page) {
    case "heliSwash":
      // HeliQuad has collective but no swashplate: the page shows only that.
      return has(p, "H_COL_MIN");
    case "heliRotor":
      return true;
    case "heliTail":
      return has(p, "H_TAIL_TYPE");
  }
}

// ------------------------------------------------------------ outputs

/** ArduPilot SERVOn_FUNCTION values heli firmware uses. */
export const FN = {
  rsc: 31, // HeliRSC: main rotor throttle / governor
  tailRsc: 32, // HeliTailRSC: direct-drive variable-pitch tail motor
  motor: (n: number) => 32 + n, // Motor1 = 33 …
} as const;

// ------------------------------------------------------------ swashplate

export const SWASH_TYPES: [number, string][] = [
  [0, "H3 Generic"],
  [1, "H1 non-CCPM"],
  [2, "H3-140"],
  [3, "H3-120"],
  [4, "H4-90"],
  [5, "H4-45"],
];

export const TAIL_TYPES: [number, string][] = [
  [0, "Servo only"],
  [1, "Servo with external gyro"],
  [2, "Direct drive, variable pitch"],
  [3, "Direct drive, fixed pitch CW"],
  [4, "Direct drive, fixed pitch CCW"],
  [5, "Direct drive, variable pitch, external governor"],
];

export const RSC_MODES = [1, 2, 3, 4] as const;

export interface SwashServo {
  /** 1-based servo of this swashplate. */
  n: number;
  /** SERVOn_FUNCTION value that drives it (Motor1 = 33 …). */
  fn: number;
  /** Where it sits around the plate, degrees clockwise from the nose; null for H1's collective servo. */
  angle: number | null;
  /** Mixer factors (before ArduPilot's 0.45 cyclic scale). */
  roll: number;
  pitch: number;
  collective: number;
}

/** Motor numbers of each swashplate's servos (4th only on H4 plates). */
const SWASH_MOTORS: Record<1 | 2, Record<HeliFrame, number[]>> = {
  1: { single: [1, 2, 3, 5], dual: [1, 2, 3, 7], quad: [] },
  2: { single: [], dual: [4, 5, 6, 8], quad: [] },
};

/**
 * The servos of swashplate `plate` and how ArduPilot mixes them, for the
 * diagram and the outputs table. `H3 Generic` takes its positions and phase
 * angle from H_SW_H3_* (H_SW2_H3_* for plate 2).
 */
export function swashServos(p: Params, frame: HeliFrame, plate: 1 | 2 = 1): SwashServo[] {
  const pre = plate === 1 ? "H_SW_" : "H_SW2_";
  if (!has(p, `${pre}TYPE`)) return [];
  const motors = SWASH_MOTORS[plate][frame];
  if (!motors.length) return [];
  const type = val(p, `${pre}TYPE`, 3);
  const byAngle = (n: number, a: number): SwashServo => ({
    n,
    fn: FN.motor(motors[n - 1]),
    angle: norm(a),
    roll: round(Math.cos(rad(a + 90))),
    pitch: round(Math.cos(rad(a))),
    collective: 1,
  });
  const raw = (n: number, roll: number, pitch: number, collective: number): SwashServo => ({
    n,
    fn: FN.motor(motors[n - 1]),
    angle: roll === 0 && pitch === 0 ? null : norm((Math.atan2(-roll, pitch) * 180) / Math.PI),
    roll,
    pitch,
    collective,
  });
  switch (type) {
    case 0: {
      const ph = val(p, `${pre}H3_PHANG`);
      return [1, 2, 3].map((n) => byAngle(n, val(p, `${pre}H3_SV${n}_POS`, [-60, 60, 180][n - 1]) - ph));
    }
    case 1:
      return [raw(1, 1, 0, 0), raw(2, 0, 1, 0), raw(3, 0, 0, 1)];
    case 2:
      return [raw(1, 1, 1, 1), raw(2, -1, 1, 1), raw(3, 0, -1, 1)];
    case 4:
      return [byAngle(1, -90), byAngle(2, 90), byAngle(3, 180), byAngle(4, 0)];
    case 5:
      return [byAngle(1, -45), byAngle(2, 45), byAngle(3, -135), byAngle(4, 135)];
    case 3:
    default:
      return [byAngle(1, -60), byAngle(2, 60), byAngle(3, 180)];
  }
}

const rad = (d: number) => (d * Math.PI) / 180;
const round = (v: number) => Math.round(v * 1000) / 1000 + 0; // + 0 turns -0 into 0
const norm = (a: number) => {
  let x = ((a % 360) + 360) % 360;
  if (x > 180) x -= 360;
  return round(x);
};

// ------------------------------------------------------------ collective

/** Blade pitch (deg) at a collective servo PWM, from H_COL_MIN/MAX and H_COL_ANG_MIN/MAX. */
export function bladePitch(p: Params, pwm: number): number | null {
  const lo = val(p, "H_COL_MIN", 1250);
  const hi = val(p, "H_COL_MAX", 1750);
  if (hi === lo || !has(p, "H_COL_ANG_MIN")) return null;
  const a0 = val(p, "H_COL_ANG_MIN");
  const a1 = val(p, "H_COL_ANG_MAX");
  return a0 + ((pwm - lo) / (hi - lo)) * (a1 - a0);
}

/** Collective PWM for a blade pitch (deg); the inverse of bladePitch. */
export function collectivePwm(p: Params, deg: number): number | null {
  const a0 = val(p, "H_COL_ANG_MIN");
  const a1 = val(p, "H_COL_ANG_MAX");
  if (a0 === a1 || !has(p, "H_COL_ANG_MIN")) return null;
  const lo = val(p, "H_COL_MIN", 1250);
  const hi = val(p, "H_COL_MAX", 1750);
  return lo + ((deg - a0) / (a1 - a0)) * (hi - lo);
}

/** H_SV_MAN: manual servo positions for setting up the swashplate. Arming turns it off. */
export const SERVO_MODES = [0, 4, 3, 2, 1] as const;

// ------------------------------------------------------------ throttle curve

export const THRCRV = ["H_RSC_THRCRV_0", "H_RSC_THRCRV_25", "H_RSC_THRCRV_50", "H_RSC_THRCRV_75", "H_RSC_THRCRV_100"] as const;

/** The five throttle curve points (%), or null when the firmware has none. */
export function throttleCurve(p: Params): number[] | null {
  if (!THRCRV.every((n) => has(p, n))) return null;
  return THRCRV.map((n) => val(p, n));
}

// ------------------------------------------------------------ checks

export interface HeliIssue {
  /** i18n key under heli.issue. */
  key: string;
  page: HeliPage;
  /** Values for the message. */
  vars?: Record<string, string | number>;
  /** Blocks arming (ArduPilot refuses) or only advice. */
  blocks: boolean;
}

/**
 * What is wrong or missing in the heli setup. `blocks` mirrors ArduPilot's
 * heli arming checks (it refuses to arm); the rest are outputs that aren't
 * assigned or values that work but fly badly.
 */
export function heliIssues(fw: Firmware | null | undefined, p: Params): HeliIssue[] {
  const frame = heliFrame(fw, p);
  if (!frame) return [];
  const out: HeliIssue[] = [];
  const add = (page: HeliPage, key: string, blocks: boolean, vars?: HeliIssue["vars"]) => out.push({ page, key, blocks, vars });
  const assigned = (fn: number) => Object.keys(p).some((k) => /^SERVO\d+_FUNCTION$/.test(k) && p[k]!.value === fn);

  // Swashplate and collective.
  // Not an arming check: arming puts the servos back under flight control.
  if (val(p, "H_SV_MAN") !== 0) add("heliSwash", "servoManual", false);
  const angMin = val(p, "H_COL_ANG_MIN", -90);
  const angMax = val(p, "H_COL_ANG_MAX", 90);
  if (has(p, "H_COL_ANG_MIN") && angMin === -90) add("heliSwash", "angMinUnset", true);
  if (has(p, "H_COL_ANG_MAX") && angMax === 90) add("heliSwash", "angMaxUnset", true);
  if (has(p, "H_COL_MIN") && val(p, "H_COL_MIN") >= val(p, "H_COL_MAX")) add("heliSwash", "colOrder", false);
  if (has(p, "H_COL_ANG_MIN") && angMin >= angMax) add("heliSwash", "angOrder", false);
  const zt = val(p, "H_COL_ZERO_THRST");
  if (has(p, "H_COL_ZERO_THRST") && angMin < angMax && (zt < angMin || zt > angMax)) add("heliSwash", "zeroOutside", false);
  for (const plate of [1, 2] as const) {
    const pre = plate === 1 ? "H_SW_" : "H_SW2_";
    if (val(p, `${pre}TYPE`) === 0 && Math.abs(val(p, `${pre}H3_PHANG`)) > 30) add("heliSwash", "phaseRange", true, { name: `${pre}H3_PHANG` });
    const missing = swashServos(p, frame, plate).filter((s) => !assigned(s.fn));
    if (missing.length) add("heliSwash", "swashOutputs", false, { list: missing.map((s) => `Motor${s.fn - 32}`).join(", ") });
  }

  // Rotor speed controller.
  const mode = val(p, "H_RSC_MODE");
  if (mode < 1 || mode > 4) add("heliRotor", "rscMode", true);
  const sp = val(p, "H_RSC_SETPOINT", 70);
  if (sp < 10 || sp > 100) add("heliRotor", "setpointRange", true);
  for (const n of ["H_RSC_IDLE", "H_RSC_CRITICAL"]) {
    const v = val(p, n);
    if (has(p, n) && (v < 0 || v > 100)) add("heliRotor", "pctRange", true, { name: n });
  }
  if (has(p, "H_RSC_RUNUP_TIME") && val(p, "H_RSC_RUNUP_TIME") <= val(p, "H_RSC_RAMP_TIME")) add("heliRotor", "runup", true);
  const curve = throttleCurve(p);
  if (curve && (mode === 3 || mode === 4) && curve.some((v, i) => i > 0 && v < curve[i - 1])) add("heliRotor", "curveFalls", false);
  if (!assigned(FN.rsc)) add("heliRotor", "rscOutput", false);

  // Tail (single rotor only).
  if (has(p, "H_TAIL_TYPE")) {
    const tail = val(p, "H_TAIL_TYPE");
    if (!assigned(FN.motor(4))) add("heliTail", "tailOutput", false);
    if (tail === 1 && !assigned(FN.motor(7))) add("heliTail", "gyroOutput", false);
    if ((tail === 2 || tail === 5) && !assigned(FN.tailRsc)) add("heliTail", "tailRscOutput", false);
    for (const n of ["H_GYR_GAIN", "H_GYR_GAIN_ACRO"]) {
      const v = val(p, n);
      if (has(p, n) && (v < 0 || v > 1000)) add("heliTail", "gainRange", true, { name: n });
    }
    const ts = val(p, "H_TAIL_SPEED");
    if (has(p, "H_TAIL_SPEED") && (ts < 0 || ts > 100)) add("heliTail", "tailSpeedRange", true);
  }
  return out;
}

/** Sidebar marks: ✓ when a page has nothing to fix, ! when it does. */
export function heliStatus(fw: Firmware | null | undefined, p: Params): Partial<Record<HeliPage, boolean>> {
  if (!heliFrame(fw, p)) return {};
  const issues = heliIssues(fw, p);
  const out: Partial<Record<HeliPage, boolean>> = {};
  for (const page of HELI_PAGES) if (heliPageApplies(page, fw, p)) out[page] = !issues.some((i) => i.page === page);
  return out;
}

/** Outputs for a tail type: Motor4 always, plus the gyro gain or tail motor. */
export function tailFunctions(tail: number): number[] {
  if (tail === 1) return [FN.motor(4), FN.motor(7)];
  if (tail === 2 || tail === 5) return [FN.motor(4), FN.tailRsc];
  return [FN.motor(4)];
}
