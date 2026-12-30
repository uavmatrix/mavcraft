// Initial tune: starting values for a new multicopter (or a QuadPlane's
// lift motors) from its propeller size and battery, before the first hover
// and autotune. The relations are the ones the ArduPilot tuning guide gives
// ("Setting the Aircraft Up for Tuning") and that ground stations have
// offered as an initial-parameters calculator since Copter 4.0:
//
//   gyro filter   max(20, round(289.22 · prop^-0.838)) Hz
//   rate filters  FLTT/FLTD = max(10, gyro / 2), FLTE 0; yaw FLTE 2, FLTD 0
//   roll/pitch    accel max = max(10000, round₁₀₀(−2.613267p³ + 343.39216p² − 15083.7121p + 235771)) cdeg/s²
//   yaw           accel max = max(8000, round₁₀₀(−900p + 36000)) cdeg/s²
//   acro yaw      ACRO_YAW_P = 0.5 · yaw accel / 4500 (ACRO_Y_RATE = 45 × that, from 4.5)
//   thrust expo   min(0.80, round₂(0.15686 · ln p + 0.23693)); 0.2 for T-Motor Flame ESCs
//   battery       MOT_BAT_VOLT_MAX/MIN = cells × cell max/min,
//                 BATT_LOW_VOLT = cells × (min + 0.3), BATT_CRT_VOLT = cells × (min + 0.2),
//                 BATT_ARM_VOLT = (cells − 1) × 0.1 + cells × (min + 0.3)
//
// Values are in ArduPilot 4.6 names and units; paramValue() and setParam()
// resolve the 4.7 names (ATC_ACC_P_MAX in °/s², PSC_D_ACC_P ...).
// Pure logic; the page is views/setup/tuning/InitialTunePage.tsx.
import { paramValue } from "./paramNames";

type Params = Record<string, { value: number } | undefined>;

export type Chemistry = "lipo" | "lipohv" | "liion" | "custom";

/** Full and empty cell voltage for each battery kind. */
export const CHEMISTRY: Record<Exclude<Chemistry, "custom">, { max: number; min: number }> = {
  lipo: { max: 4.2, min: 3.3 },
  lipohv: { max: 4.35, min: 3.3 },
  liion: { max: 4.1, min: 2.8 },
};

export interface TuneInputs {
  /** Propeller diameter in inches. */
  prop: number;
  cells: number;
  chemistry: Chemistry;
  cellMax: number;
  cellMin: number;
  /** T-Motor Flame (and similar fixed-range) ESCs: PWM 1100–1940, linear thrust. */
  flameEsc: boolean;
  /** Also suggest battery failsafe actions and a basic fence (Copter only). */
  safety: boolean;
}

export const DEFAULT_INPUTS: TuneInputs = {
  prop: 9,
  cells: 4,
  chemistry: "lipo",
  cellMax: 4.2,
  cellMin: 3.3,
  flameEsc: false,
  safety: true,
};

/** Accepted input ranges. */
// The smallest prop keeps the gyro filter within INS_GYRO_FILTER's 256 Hz.
export const LIMITS = {
  prop: [1.5, 80],
  cells: [1, 24],
  cellMax: [3.5, 4.5],
  cellMin: [2.5, 3.8],
} as const;

export type InputError = "prop" | "cells" | "cellMax" | "cellMin" | "cellOrder" | "cellGap";

/** What is wrong with the inputs, if anything. */
export function inputErrors(i: TuneInputs): InputError[] {
  const out: InputError[] = [];
  const bad = (v: number, [lo, hi]: readonly [number, number]) => !Number.isFinite(v) || v < lo || v > hi;
  if (bad(i.prop, LIMITS.prop)) out.push("prop");
  if (bad(i.cells, LIMITS.cells) || !Number.isInteger(i.cells)) out.push("cells");
  if (bad(i.cellMax, LIMITS.cellMax)) out.push("cellMax");
  if (bad(i.cellMin, LIMITS.cellMin)) out.push("cellMin");
  if (!out.includes("cellMax") && !out.includes("cellMin")) {
    if (i.cellMin >= i.cellMax) out.push("cellOrder");
    // The arming voltage sits above empty + 0.3 V a cell; a full pack must clear it.
    else if (!out.includes("cells") && calculate(i).battArm >= calculate(i).batVoltMax) out.push("cellGap");
  }
  return out;
}

/** Round to `d` decimals, without float noise (14.700000000000001 → 14.7). */
const round = (v: number, d: number) => Number((Math.round(v * 10 ** d) / 10 ** d).toFixed(d));
/** Round to the nearest hundred. */
const round100 = (v: number) => Math.round(v / 100) * 100;

/** The computed values, in 4.6 units (accelerations in cdeg/s²). */
export interface TuneValues {
  gyroFilter: number;
  accelFilter: number;
  rateFltRp: number;
  rateFltYaw: number;
  accelRp: number;
  accelYaw: number;
  acroYawP: number;
  thrMixMan: number;
  thrustExpo: number;
  thrustHover: number;
  batVoltMax: number;
  batVoltMin: number;
  battArm: number;
  battLow: number;
  battCrit: number;
}

export function calculate(i: TuneInputs): TuneValues {
  const p = i.prop;
  const gyroFilter = Math.max(20, Math.round(289.22 * p ** -0.838));
  const rateFlt = Math.max(10, gyroFilter / 2);
  const accelYaw = Math.max(8000, round100(-900 * p + 36000));
  const accelRp = Math.max(10000, round100(-2.613267 * p ** 3 + 343.39216 * p ** 2 - 15083.7121 * p + 235771));
  const expo = i.flameEsc ? 0.2 : Math.min(0.8, round(0.15686 * Math.log(p) + 0.23693, 2));
  const n = i.cells;
  return {
    gyroFilter,
    accelFilter: 10,
    rateFltRp: rateFlt,
    rateFltYaw: rateFlt,
    accelRp,
    accelYaw,
    acroYawP: round((0.5 * accelYaw) / 4500, 3),
    thrMixMan: 0.1,
    thrustExpo: expo,
    thrustHover: 0.2,
    batVoltMax: round(i.cellMax * n, 2),
    batVoltMin: round(i.cellMin * n, 2),
    battArm: round((n - 1) * 0.1 + (i.cellMin + 0.3) * n, 2),
    battLow: round((i.cellMin + 0.3) * n, 2),
    battCrit: round((i.cellMin + 0.2) * n, 2),
  };
}

export type SuggestionGroup = "filters" | "accel" | "motors" | "battery" | "safety";

export interface Suggestion {
  /** Parameter name as written (4.6 name, or the only name the vehicle has). */
  name: string;
  /** i18n key under `initialTune.p.` */
  key: string;
  group: SuggestionGroup;
  /** Stored units of `name`. */
  value: number;
  /** The vehicle's value, in the same units; undefined when it lacks the parameter. */
  current: number | undefined;
}

/** Which controller set the calculator tunes: Copter's, or a QuadPlane's lift motors. */
export function tunePrefix(params: Params, fw?: string | null): { atc: string; mot: string; psc: string } | null {
  const has = (n: string) => paramValue(params, n, fw) !== undefined;
  if (fw !== "ardupilot") return null;
  // A traditional helicopter has no thrust curve or motor battery scaling.
  if (has("H_RSC_MODE")) return null;
  // ArduSub has Copter's names for its thrusters, but these values are for propellers in air.
  if (has("JS_GAIN_DEFAULT")) return null;
  if (has("Q_A_RAT_RLL_P")) return { atc: "Q_A", mot: "Q_M", psc: "Q_P" };
  if (has("ATC_RAT_RLL_P") && has("MOT_THST_EXPO")) return { atc: "ATC", mot: "MOT", psc: "PSC" };
  return null;
}

/**
 * The suggested values the vehicle has a parameter for, in display order.
 * Parameters the vehicle lacks are left out (an older or newer release, or a
 * QuadPlane without Copter's acro and fence values).
 */
export function suggest(i: TuneInputs, params: Params, fw?: string | null): Suggestion[] {
  const pre = tunePrefix(params, fw);
  if (!pre) return [];
  const v = calculate(i);
  const { atc, mot } = pre;
  const quad = atc === "Q_A";
  const out: Suggestion[] = [];
  const cur = (n: string) => paramValue(params, n, fw);
  const add = (group: SuggestionGroup, name: string, key: string, value: number) => {
    const c = cur(name);
    if (c !== undefined) out.push({ name, key, group, value, current: c });
    return c !== undefined;
  };

  add("filters", "INS_GYRO_FILTER", "gyroFilter", v.gyroFilter);
  add("filters", "INS_ACCEL_FILTER", "accelFilter", v.accelFilter);
  if (cur(`${atc}_RAT_RLL_FLTD`) !== undefined) {
    for (const [ax, axKey] of [["RLL", "roll"], ["PIT", "pitch"]] as const) {
      add("filters", `${atc}_RAT_${ax}_FLTT`, `${axKey}Fltt`, v.rateFltRp);
      add("filters", `${atc}_RAT_${ax}_FLTD`, `${axKey}Fltd`, v.rateFltRp);
      add("filters", `${atc}_RAT_${ax}_FLTE`, `${axKey}Flte`, 0);
    }
    add("filters", `${atc}_RAT_YAW_FLTT`, "yawFltt", v.rateFltYaw);
    add("filters", `${atc}_RAT_YAW_FLTD`, "yawFltd", 0);
    add("filters", `${atc}_RAT_YAW_FLTE`, "yawFlte", 2);
  } else {
    // ArduPilot 3.x: one filter per axis.
    add("filters", `${atc}_RAT_RLL_FILT`, "rollFilt", v.rateFltRp);
    add("filters", `${atc}_RAT_PIT_FILT`, "pitchFilt", v.rateFltRp);
    add("filters", `${atc}_RAT_YAW_FILT`, "yawFilt", 2);
  }

  add("accel", `${atc}_ACCEL_R_MAX`, "accelRoll", v.accelRp);
  add("accel", `${atc}_ACCEL_P_MAX`, "accelPitch", v.accelRp);
  add("accel", `${atc}_ACCEL_Y_MAX`, "accelYaw", v.accelYaw);
  if (!quad) {
    // Copter 4.5 turned ACRO_YAW_P (a gain of 45 °/s) into ACRO_Y_RATE in °/s.
    if (!add("accel", "ACRO_YAW_P", "acroYawP", v.acroYawP)) add("accel", "ACRO_Y_RATE", "acroYRate", round(v.acroYawP * 45, 1));
  }
  add("accel", `${atc}_THR_MIX_MAN`, "thrMixMan", v.thrMixMan);

  add("motors", `${mot}_THST_EXPO`, "thrustExpo", v.thrustExpo);
  add("motors", `${mot}_THST_HOVER`, "thrustHover", v.thrustHover);
  if (i.flameEsc) {
    add("motors", `${mot}_PWM_MIN`, "pwmMin", 1100);
    add("motors", `${mot}_PWM_MAX`, "pwmMax", 1940);
  }

  add("battery", `${mot}_BAT_VOLT_MAX`, "batVoltMax", v.batVoltMax);
  add("battery", `${mot}_BAT_VOLT_MIN`, "batVoltMin", v.batVoltMin);
  add("battery", "BATT_ARM_VOLT", "battArm", v.battArm);
  add("battery", "BATT_LOW_VOLT", "battLow", v.battLow);
  add("battery", "BATT_CRT_VOLT", "battCrit", v.battCrit);

  // A plane's failsafe and fence actions mean something else; Copter only.
  if (i.safety && !quad) {
    add("safety", "BATT_FS_LOW_ACT", "fsLowAct", 2); // RTL
    add("safety", "BATT_FS_CRT_ACT", "fsCrtAct", 1); // Land
    add("safety", "FENCE_ENABLE", "fenceEnable", 1);
    add("safety", "FENCE_TYPE", "fenceType", 7); // altitude + circle + polygon
    add("safety", "FENCE_ACTION", "fenceAction", 3); // SmartRTL, else RTL, else Land
    add("safety", "FENCE_ALT_MAX", "fenceAltMax", 120);
    add("safety", "FENCE_RADIUS", "fenceRadius", 150);
  }
  return out;
}

/** Two parameter values that a MAVLink float can't tell apart. */
const same = (a: number, b: number) => Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 1e-6 + 1e-9;

/** Suggestions that would change the vehicle. */
export const changed = (list: Suggestion[]) => list.filter((s) => s.current !== undefined && !same(s.current, s.value));

/** Hover thrust before any flight: this page's and the First hover page's, and ArduPilot's own (AP_MOTORS_THST_HOVER_DEFAULT). */
const START_HOVER = [0.2, 0.25, 0.35];

/**
 * True when MOT_THST_HOVER was learned in flight, not just set. ArduPilot moves
 * it a little every cycle of a hover, so it never stays on a start value.
 * `start`: the vehicle's own default, when it told us.
 */
export function hoverLearned(hover: number | undefined, start?: number): boolean {
  if (hover === undefined || !(hover > 0)) return false;
  return ![...START_HOVER, ...(start === undefined ? [] : [start])].some((v) => same(v, hover));
}

/** Why the after-hover step waits: not hovered yet, or learning is off so a hover changes nothing. Null when it doesn't wait. */
export function hoverWait(params: Params, fw?: string | null, defaults: Record<string, number> = {}): { why: "hoverNotYet" | "hoverLearnOff"; param: string } | null {
  const pre = tunePrefix(params, fw);
  if (!pre) return null;
  const hover = paramValue(params, `${pre.mot}_THST_HOVER`, fw);
  if (hover === undefined || !(hover > 0) || hoverLearned(hover, defaults[`${pre.mot}_THST_HOVER`])) return null;
  const param = `${pre.mot}_HOVER_LEARN`;
  return { why: paramValue(params, param, fw) === 0 ? "hoverLearnOff" : "hoverNotYet", param };
}

/**
 * After the first hover has learned MOT_THST_HOVER: the throttle mix goes up
 * to 0.5 and the vertical acceleration controller follows the hover thrust
 * (P = hover, I = 2 × hover, in 4.6 units). Empty until hover is learned.
 */
export function afterHover(params: Params, fw?: string | null, defaults: Record<string, number> = {}): Suggestion[] {
  const pre = tunePrefix(params, fw);
  if (!pre) return [];
  const hover = paramValue(params, `${pre.mot}_THST_HOVER`, fw);
  if (hover === undefined || !hoverLearned(hover, defaults[`${pre.mot}_THST_HOVER`])) return [];
  const out: Suggestion[] = [];
  const add = (name: string, key: string, value: number) => {
    const c = paramValue(params, name, fw);
    if (c !== undefined) out.push({ name, key, group: "motors", value, current: c });
  };
  add(`${pre.atc}_THR_MIX_MAN`, "thrMixMan", 0.5);
  add(`${pre.psc}_ACCZ_P`, "acczP", round(hover, 3));
  add(`${pre.psc}_ACCZ_I`, "acczI", round(2 * hover, 3));
  return out;
}
