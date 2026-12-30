// Tuning pages: which parameters each page offers, their safe ranges, and the
// review every change goes through before it is written. Pure data and logic;
// the pages are in views/setup/tuning.
//
// Parameters are named by their ArduPilot 4.6 (or PX4) name. paramValue() and
// core.setParam() resolve the 4.7 name and unit, so the tables never branch
// on the release. A row whose parameter the vehicle doesn't have is hidden,
// which is also how one table serves Copter, Plane, QuadPlane and Rover.
import { paramValue } from "./paramNames";

export type Range = [number, number];

/** One tunable value, in the asked name's unit. Ranges are in shown units (after `scale`). */
export interface TuneDef {
  name: string;
  /** i18n key under `tuning.p.` */
  key: string;
  unit?: string;
  /** Stored to shown (cdeg → deg is 0.01). */
  scale?: number;
  step: number;
  /** Hard limits: a value outside is refused. */
  hard: Range;
  /** Outside these the change is flagged in the review. */
  safe?: Range;
  /** Pick from a list instead of a number (stored values). */
  options?: number[];
  /** A bitmask, one toggle per bit (bit numbers). */
  bits?: number[];
  /** Bits only some vehicles know, each with a parameter that tells them apart. */
  bitNeeds?: Record<number, string>;
  /** Also written when this one changes: `name` = this value × `k` (stored units). */
  links?: { name: string; k: number }[];
  /** A slider between two words instead of a number field. */
  slider?: { lo: string; hi: string };
  /** Read only when the autopilot starts: always, or only when it is turned on (its filters are made at boot). */
  boot?: "always" | "on";
}

export interface TuneSection {
  id: string;
  defs: TuneDef[];
}

const d = (
  name: string,
  key: string,
  step: number,
  hard: Range,
  safe?: Range,
  more: Partial<TuneDef> = {},
): TuneDef => ({ name, key, step, hard, safe, ...more });

// ---------------------------------------------------------------- basic

/**
 * Basic tuning: a few values that change how the vehicle feels, for each
 * kind of vehicle. Sections with nothing the vehicle has are hidden.
 */
export const BASIC: TuneSection[] = [
  {
    id: "copterFeel",
    defs: [
      d("ATC_INPUT_TC", "rcFeel", 0.01, [0, 1], [0.05, 0.5], {
        unit: "s",
        slider: { lo: "crisp", hi: "soft" },
      }),
      d("ATC_RAT_RLL_P", "rpSensitivity", 0.005, [0.01, 0.5], [0.05, 0.3], {
        links: [
          { name: "ATC_RAT_PIT_P", k: 1 },
          { name: "ATC_RAT_RLL_I", k: 1 },
          { name: "ATC_RAT_PIT_I", k: 1 },
        ],
      }),
      d("ATC_ANG_RLL_P", "rpAngle", 0.1, [3, 12], [3.5, 10], {
        links: [{ name: "ATC_ANG_PIT_P", k: 1 }],
      }),
      d("ATC_RAT_YAW_P", "yawSensitivity", 0.01, [0.1, 2.5], [0.1, 1], {
        links: [{ name: "ATC_RAT_YAW_I", k: 0.1 }],
      }),
      d("ANGLE_MAX", "leanMax", 1, [10, 80], [15, 45], {
        unit: "°",
        scale: 0.01,
      }),
    ],
  },
  {
    id: "copterThrottle",
    defs: [
      d("MOT_THST_HOVER", "hover", 1, [12.5, 68.75], [15, 60], {
        unit: "%",
        scale: 100,
      }),
      d("MOT_HOVER_LEARN", "hoverLearn", 1, [0, 2], undefined, {
        options: [0, 1, 2],
      }),
      d("PSC_ACCZ_P", "throttleAccel", 0.05, [0.1, 2.5], [0.3, 1], {
        links: [{ name: "PSC_ACCZ_I", k: 2 }],
      }),
      d("THR_DZ", "throttleDz", 10, [0, 300], [30, 200], { unit: "µs" }),
    ],
  },
  {
    id: "planeFeel",
    defs: [
      d("RLL2SRV_TCONST", "rollTc", 0.05, [0.4, 1], [0.4, 0.8], { unit: "s" }),
      d("PTCH2SRV_TCONST", "pitchTc", 0.05, [0.4, 1], [0.4, 0.8], {
        unit: "s",
      }),
      d("RLL2SRV_RMAX", "rollRateMax", 5, [0, 180], [60, 120], { unit: "°/s" }),
      d("ROLL_LIMIT_DEG", "rollLimit", 1, [5, 90], [35, 65], { unit: "°" }),
      d("LIM_ROLL_CD", "rollLimit", 1, [5, 90], [35, 65], {
        unit: "°",
        scale: 0.01,
      }),
      d("NAVL1_PERIOD", "l1Period", 0.5, [1, 60], [10, 25], { unit: "s" }),
    ],
  },
  {
    id: "planeEnergy",
    defs: [
      d("AIRSPEED_CRUISE", "cruiseAirspeed", 0.5, [5, 100], undefined, {
        unit: "m/s",
      }),
      d("TRIM_ARSPD_CM", "cruiseAirspeed", 0.5, [5, 100], undefined, {
        unit: "m/s",
        scale: 0.01,
      }),
      d("TECS_CLMB_MAX", "climbMax", 0.1, [0.1, 20], [2, 10], { unit: "m/s" }),
      d("TECS_SINK_MIN", "sinkMin", 0.1, [0.1, 10], [1, 4], { unit: "m/s" }),
      d("TECS_SINK_MAX", "sinkMax", 0.1, [0, 20], [3, 10], { unit: "m/s" }),
      d("TRIM_THROTTLE", "cruiseThrottle", 1, [0, 100], [30, 70], {
        unit: "%",
      }),
    ],
  },
  {
    id: "roverFeel",
    defs: [
      d("CRUISE_SPEED", "cruiseSpeed", 0.1, [0, 100], undefined, {
        unit: "m/s",
      }),
      d("CRUISE_THROTTLE", "cruiseThrottle", 1, [0, 100], [20, 80], {
        unit: "%",
      }),
      d("ATC_STR_RAT_FF", "steerFf", 0.01, [0, 3], [0.05, 1.5]),
      d("ATC_STR_RAT_MAX", "steerRateMax", 5, [0, 1000], [30, 360], {
        unit: "°/s",
      }),
      d("ATC_TURN_MAX_G", "turnMaxG", 0.05, [0.1, 10], [0.2, 1], { unit: "g" }),
      d("ATC_ACCEL_MAX", "accelMax", 0.1, [0, 10], [0.5, 5], { unit: "m/s²" }),
      d("ATC_SPEED_P", "speedP", 0.01, [0.01, 2], [0.05, 1]),
    ],
  },
  {
    id: "px4Feel",
    defs: [
      d("MPC_THR_HOVER", "hover", 1, [10, 80], [15, 70], {
        unit: "%",
        scale: 100,
      }),
      d("MC_ROLLRATE_K", "rollGain", 0.05, [0.01, 5], [0.3, 3]),
      d("MC_PITCHRATE_K", "pitchGain", 0.05, [0.01, 5], [0.3, 3]),
      d("MC_YAWRATE_K", "yawGain", 0.05, [0.01, 5], [0.3, 3]),
      d("MPC_MAN_TILT_MAX", "leanMax", 1, [1, 90], [15, 45], { unit: "°" }),
      d("MPC_MAN_Y_MAX", "yawRateMax", 5, [0, 400], [60, 250], { unit: "°/s" }),
      d("FW_R_TC", "rollTc", 0.05, [0.2, 1], [0.3, 0.8], { unit: "s" }),
      d("FW_P_TC", "pitchTc", 0.05, [0.2, 1], [0.3, 0.8], { unit: "s" }),
    ],
  },
  {
    id: "autotune",
    defs: [
      // Yaw D is a multicopter's (as is AUTOTUNE_AGGR); planes and helicopters have the first three.
      d("AUTOTUNE_AXES", "autotuneAxes", 1, [0, 15], undefined, {
        bits: [0, 1, 2, 3],
        bitNeeds: { 3: "AUTOTUNE_AGGR" },
      }),
      d("AUTOTUNE_AGGR", "autotuneAggr", 0.005, [0.05, 0.1], [0.075, 0.1]),
      d("AUTOTUNE_LEVEL", "autotuneLevel", 1, [0, 10], [5, 7]),
      d("Q_AUTOTUNE_AXES", "autotuneAxesQ", 1, [0, 15], undefined, {
        bits: [0, 1, 2, 3],
      }),
      d("Q_AUTOTUNE_AGGR", "autotuneAggrQ", 0.005, [0.05, 0.1], [0.075, 0.1]),
    ],
  },
];

// ---------------------------------------------------------------- extended

/** Controller terms, as ArduPilot names their suffixes. */
export const TERMS = [
  "P",
  "I",
  "D",
  "FF",
  "IMAX",
  "FLTT",
  "FLTE",
  "FLTD",
  "SMAX",
] as const;
export type Term = (typeof TERMS)[number];

/** Limits per term when a row has none of its own: hard, safe, step, unit. */
const TERM: Record<Term, { hard: Range; step: number; unit?: string }> = {
  P: { hard: [0, 50], step: 0.005 },
  I: { hard: [0, 50], step: 0.005 },
  D: { hard: [0, 1], step: 0.0001 },
  FF: { hard: [0, 5], step: 0.005 },
  IMAX: { hard: [0, 4500], step: 0.01 },
  FLTT: { hard: [0, 500], step: 1, unit: "Hz" },
  FLTE: { hard: [0, 500], step: 1, unit: "Hz" },
  FLTD: { hard: [0, 500], step: 1, unit: "Hz" },
  SMAX: { hard: [0, 200], step: 1 },
};

/** One controller: `prefix` + term is the parameter (ATC_RAT_RLL_ + P). */
export interface PidRow {
  /** i18n key under `tuning.row.` */
  key: string;
  prefix: string;
  /** Terms this controller has. A term the vehicle lacks is shown empty. */
  terms: Term[];
  /** PX4 names its terms differently: term → full parameter name. */
  names?: Partial<Record<Term, string>>;
}

export interface PidTable {
  id: string;
  rows: PidRow[];
}

const ALL: Term[] = [...TERMS];
const r = (key: string, prefix: string, terms: Term[] = ALL): PidRow => ({
  key,
  prefix,
  terms,
});
const px4 = (key: string, names: Partial<Record<Term, string>>): PidRow => ({
  key,
  prefix: "",
  terms: Object.keys(names) as Term[],
  names,
});

/** Extended tuning: every controller's terms, one table per loop. */
export const PID_TABLES: PidTable[] = [
  {
    id: "rate",
    rows: [
      r("rollRate", "ATC_RAT_RLL_"),
      r("pitchRate", "ATC_RAT_PIT_"),
      r("yawRate", "ATC_RAT_YAW_"),
      r("rollRate", "RLL_RATE_"),
      r("pitchRate", "PTCH_RATE_"),
      r("yawRate", "YAW_RATE_"),
      r("qRollRate", "Q_A_RAT_RLL_"),
      r("qPitchRate", "Q_A_RAT_PIT_"),
      r("qYawRate", "Q_A_RAT_YAW_"),
      r("steerRate", "ATC_STR_RAT_"),
      r("speed", "ATC_SPEED_"),
      r("balance", "ATC_BAL_"),
      r("sail", "ATC_SAIL_"),
      px4("rollRate", {
        P: "MC_ROLLRATE_P",
        I: "MC_ROLLRATE_I",
        D: "MC_ROLLRATE_D",
        FF: "MC_ROLLRATE_FF",
        IMAX: "MC_RR_INT_LIM",
      }),
      px4("pitchRate", {
        P: "MC_PITCHRATE_P",
        I: "MC_PITCHRATE_I",
        D: "MC_PITCHRATE_D",
        FF: "MC_PITCHRATE_FF",
        IMAX: "MC_PR_INT_LIM",
      }),
      px4("yawRate", {
        P: "MC_YAWRATE_P",
        I: "MC_YAWRATE_I",
        D: "MC_YAWRATE_D",
        FF: "MC_YAWRATE_FF",
        IMAX: "MC_YR_INT_LIM",
      }),
      px4("fwRollRate", {
        P: "FW_RR_P",
        I: "FW_RR_I",
        D: "FW_RR_D",
        FF: "FW_RR_FF",
        IMAX: "FW_RR_IMAX",
      }),
      px4("fwPitchRate", {
        P: "FW_PR_P",
        I: "FW_PR_I",
        D: "FW_PR_D",
        FF: "FW_PR_FF",
        IMAX: "FW_PR_IMAX",
      }),
      px4("fwYawRate", {
        P: "FW_YR_P",
        I: "FW_YR_I",
        D: "FW_YR_D",
        FF: "FW_YR_FF",
        IMAX: "FW_YR_IMAX",
      }),
    ],
  },
  {
    id: "angle",
    rows: [
      r("rollAngle", "ATC_ANG_RLL_", ["P"]),
      r("pitchAngle", "ATC_ANG_PIT_", ["P"]),
      r("yawAngle", "ATC_ANG_YAW_", ["P"]),
      r("qRollAngle", "Q_A_ANG_RLL_", ["P"]),
      r("qPitchAngle", "Q_A_ANG_PIT_", ["P"]),
      r("qYawAngle", "Q_A_ANG_YAW_", ["P"]),
      r("steerAngle", "ATC_STR_ANG_", ["P"]),
      px4("rollAngle", { P: "MC_ROLL_P" }),
      px4("pitchAngle", { P: "MC_PITCH_P" }),
      px4("yawAngle", { P: "MC_YAW_P" }),
    ],
  },
  {
    id: "position",
    rows: [
      r("accZ", "PSC_ACCZ_", [
        "P",
        "I",
        "D",
        "FF",
        "IMAX",
        "FLTT",
        "FLTE",
        "FLTD",
        "SMAX",
      ]),
      r("velZ", "PSC_VELZ_", ["P", "I", "D", "FF", "IMAX", "FLTE", "FLTD"]),
      r("posZ", "PSC_POSZ_", ["P"]),
      r("velXY", "PSC_VELXY_", ["P", "I", "D", "FF", "IMAX", "FLTE", "FLTD"]),
      r("posXY", "PSC_POSXY_", ["P"]),
      px4("velZ", {
        P: "MPC_Z_VEL_P_ACC",
        I: "MPC_Z_VEL_I_ACC",
        D: "MPC_Z_VEL_D_ACC",
      }),
      px4("posZ", { P: "MPC_Z_P" }),
      px4("velXY", {
        P: "MPC_XY_VEL_P_ACC",
        I: "MPC_XY_VEL_I_ACC",
        D: "MPC_XY_VEL_D_ACC",
      }),
      px4("posXY", { P: "MPC_XY_P" }),
    ],
  },
];

/** Limits that differ from the generic term limits, by full parameter name. */
const OVERRIDES: Record<string, Partial<TuneDef>> = {
  ATC_ACCEL_R_MAX: { scale: 0.01, unit: "°/s²" },
  ATC_ACCEL_P_MAX: { scale: 0.01, unit: "°/s²" },
  ATC_ACCEL_Y_MAX: { scale: 0.01, unit: "°/s²" },
  PSC_ACCZ_IMAX: { hard: [0, 1000] },
  PSC_VELZ_D: { hard: [0, 2] },
  PSC_VELXY_FF: { hard: [0, 10] },
};

/** The parameter for one cell of a table, or undefined when the row lacks the term. */
export function cellName(row: PidRow, term: Term): string | undefined {
  if (!row.terms.includes(term)) return undefined;
  return row.names ? row.names[term] : row.prefix + term;
}

/** A definition for a table cell, so cells go through the same review as the basic page. */
export function cellDef(name: string, term: Term): TuneDef {
  const g = TERM[term];
  return {
    name,
    key: name,
    step: g.step,
    hard: g.hard,
    unit: g.unit,
    ...OVERRIDES[name],
  };
}

/** Other values on the extended page: acceleration limits and filters. */
export const EXTRA: TuneSection[] = [
  {
    id: "accel",
    defs: [
      d("ATC_ACCEL_R_MAX", "accelRoll", 1, [0, 3600], [100, 1800], {
        scale: 0.01,
        unit: "°/s²",
      }),
      d("ATC_ACCEL_P_MAX", "accelPitch", 1, [0, 3600], [100, 1800], {
        scale: 0.01,
        unit: "°/s²",
      }),
      d("ATC_ACCEL_Y_MAX", "accelYaw", 1, [0, 1800], [50, 720], {
        scale: 0.01,
        unit: "°/s²",
      }),
      d("ATC_RATE_FF_ENAB", "rateFf", 1, [0, 1], undefined, {
        options: [0, 1],
      }),
      d("ATC_THR_MIX_MAN", "thrMixMan", 0.05, [0.1, 0.9], [0.1, 0.5]),
    ],
  },
  {
    id: "filters",
    defs: [
      d("INS_GYRO_FILTER", "gyroFilter", 1, [0, 256], [10, 120], {
        unit: "Hz",
      }),
      d("INS_ACCEL_FILTER", "accelFilter", 1, [0, 256], [5, 50], {
        unit: "Hz",
      }),
      d("IMU_GYRO_CUTOFF", "gyroFilter", 1, [0, 1000], [10, 120], {
        unit: "Hz",
      }),
      d("IMU_DGYRO_CUTOFF", "dGyroFilter", 1, [0, 1000], [10, 100], {
        unit: "Hz",
      }),
    ],
  },
  {
    id: "notch",
    defs: [
      d("INS_HNTCH_ENABLE", "notchEnable", 1, [0, 1], undefined, {
        options: [0, 1],
        boot: "on",
      }),
      d("INS_HNTCH_MODE", "notchMode", 1, [0, 5], undefined, {
        options: [0, 1, 2, 3, 4, 5],
      }),
      d("INS_HNTCH_FREQ", "notchFreq", 1, [10, 495], [20, 300], { unit: "Hz" }),
      d("INS_HNTCH_BW", "notchBw", 1, [5, 250], [10, 150], { unit: "Hz" }),
      d("INS_HNTCH_ATT", "notchAtt", 1, [5, 50], [15, 50], { unit: "dB" }),
      d("INS_HNTCH_REF", "notchRef", 0.01, [0, 1], undefined),
      d("INS_HNTCH_HMNCS", "notchHarmonics", 1, [0, 255], undefined, {
        bits: [0, 1, 2, 3, 4, 5, 6, 7],
        boot: "always",
      }),
      d("IMU_GYRO_NF0_FRQ", "notchFreq", 1, [0, 1000], [20, 300], {
        unit: "Hz",
      }),
      d("IMU_GYRO_NF0_BW", "notchBw", 1, [0, 100], [5, 60], { unit: "Hz" }),
    ],
  },
  {
    id: "notch2",
    defs: [
      d("INS_HNTC2_ENABLE", "notchEnable", 1, [0, 1], undefined, {
        options: [0, 1],
        boot: "on",
      }),
      d("INS_HNTC2_MODE", "notchMode", 1, [0, 5], undefined, {
        options: [0, 1, 2, 3, 4, 5],
      }),
      d("INS_HNTC2_FREQ", "notchFreq", 1, [10, 495], [20, 300], { unit: "Hz" }),
      d("INS_HNTC2_BW", "notchBw", 1, [5, 250], [10, 150], { unit: "Hz" }),
      d("INS_HNTC2_ATT", "notchAtt", 1, [5, 50], [15, 50], { unit: "dB" }),
      d("INS_HNTC2_REF", "notchRef", 0.01, [0, 1], undefined),
      d("INS_HNTC2_HMNCS", "notchHarmonics", 1, [0, 255], undefined, {
        bits: [0, 1, 2, 3, 4, 5, 6, 7],
        boot: "always",
      }),
    ],
  },
];

// ---------------------------------------------------------------- review

type Params = Record<string, { value: number } | undefined>;

/** The value of `name` the vehicle has, in that name's unit (4.6/4.7 resolved). */
export const valueOf = (params: Params, name: string, fw?: string | null) =>
  paramValue(params, name, fw);

/** The sections of `list` that have at least one parameter on this vehicle, with only those parameters and bits. */
export function present(
  list: TuneSection[],
  params: Params,
  fw?: string | null,
): TuneSection[] {
  const has = (name: string) => valueOf(params, name, fw) !== undefined;
  const bits = (x: TuneDef): TuneDef =>
    x.bitNeeds
      ? { ...x, bits: x.bits?.filter((b) => !x.bitNeeds![b] || has(x.bitNeeds![b])) }
      : x;
  return list
    .map((s) => ({ ...s, defs: s.defs.filter((x) => has(x.name)).map(bits) }))
    .filter((s) => s.defs.length > 0);
}

/** The rows of a table the vehicle has (any term present). */
export function presentRows(
  table: PidTable,
  params: Params,
  fw?: string | null,
): PidRow[] {
  return table.rows.filter((row) =>
    row.terms.some((t) => valueOf(params, cellName(row, t)!, fw) !== undefined),
  );
}

export type Flag = "hard" | "safe" | "jump" | "sign";

export interface Change {
  name: string;
  def: TuneDef;
  from: number;
  to: number;
  /** Written because another value it is linked to changed. */
  linkedTo?: string;
  flags: Flag[];
}

const shown = (def: TuneDef, v: number) => v * (def.scale ?? 1);

/** Changes bigger than this fraction of the old value are flagged. */
export const BIG_JUMP = 0.5;

/** What is worth a second look in a change from `from` to `to` (stored units). */
export function review(def: TuneDef, from: number, to: number): Flag[] {
  const out: Flag[] = [];
  const v = shown(def, to);
  if (!isFinite(to) || v < def.hard[0] - 1e-9 || v > def.hard[1] + 1e-9)
    out.push("hard");
  else if (def.safe && (v < def.safe[0] - 1e-9 || v > def.safe[1] + 1e-9))
    out.push("safe");
  if (
    !def.options &&
    !def.bits &&
    from !== 0 &&
    isFinite(to) &&
    Math.abs(to - from) / Math.abs(from) > BIG_JUMP
  )
    out.push("jump");
  if (from !== 0 && to !== 0 && Math.sign(from) !== Math.sign(to))
    out.push("sign");
  return out;
}

/** Clamp a shown value into the hard range and onto the step grid. */
export function snap(def: TuneDef, shownValue: number): number {
  const [lo, hi] = def.hard;
  const v = Math.min(hi, Math.max(lo, shownValue));
  const k = Math.round(v / def.step) * def.step;
  return Number(Math.min(hi, Math.max(lo, k)).toPrecision(7));
}

/**
 * What was typed in a value's field, in shown units: exactly that number, not
 * the nearest slider step. "same" when the field was left as it was (`shown`
 * can be rounded, so it must not be stored), "bad" for no number, "range"
 * outside the hard range.
 */
export function typedValue(def: TuneDef, text: string, shown: string): number | "same" | "bad" | "range" {
  if (text === shown) return "same";
  const v = Number(text.replace(",", "."));
  if (text.trim() === "" || !isFinite(v)) return "bad";
  return v < def.hard[0] || v > def.hard[1] ? "range" : v;
}

/** Decimals worth showing for a step (0.005 → 3). */
export function decimalsFor(step: number): number {
  const s = String(step);
  if (s.includes("e-")) return Number(s.split("e-")[1]);
  return (s.split(".")[1] ?? "").length;
}

/**
 * Whether linked values keep this vehicle's own ratios instead of a link's `k`,
 * which is a multicopter's. A helicopter (H_RSC_MODE) flies on feed-forward and
 * starts with a rate I of six times P, and pitch is often tuned apart from roll; a
 * submarine (JS_GAIN_DEFAULT) with a vertical I of a fifth of P.
 */
export const ownRatios = (params: Params) => "H_RSC_MODE" in params || "JS_GAIN_DEFAULT" in params;

/**
 * Every write a set of pending edits makes, linked values included, without
 * the ones that would not change anything. Edits are in the asked name's
 * stored unit; `defs` finds the definition of each edited name.
 */
export function planWrites(
  pending: Record<string, number>,
  defs: (name: string) => TuneDef | undefined,
  params: Params,
  fw?: string | null,
): Change[] {
  const out = new Map<string, Change>();
  const own = ownRatios(params);
  for (const [name, to] of Object.entries(pending)) {
    const def = defs(name);
    const from = valueOf(params, name, fw);
    if (!def || from === undefined) continue;
    if (!sameValue(from, to))
      out.set(name, { name, def, from, to, flags: review(def, from, to) });
    for (const l of def.links ?? []) {
      if (name in pending && l.name in pending) continue; // edited by hand too: that edit wins
      const lf = valueOf(params, l.name, fw);
      if (lf === undefined) continue;
      if (own && !from) continue; // no ratio to keep
      const k = own ? lf / from : l.k;
      const lt = Number((to * k).toPrecision(7));
      if (sameValue(lf, lt)) continue;
      const ldef: TuneDef = {
        ...def,
        name: l.name,
        key: l.name,
        links: undefined,
        // The vehicle's own ratio can be anything: the most that is safe stays the slider's.
        hard: own ? [0, def.hard[1] * l.k] : [def.hard[0] * k, def.hard[1] * k],
        safe: def.safe && [def.safe[0] * k, def.safe[1] * k],
      };
      if (!out.has(l.name))
        out.set(l.name, {
          name: l.name,
          def: ldef,
          from: lf,
          to: lt,
          linkedTo: name,
          flags: review(ldef, lf, lt),
        });
    }
  }
  return [...out.values()];
}

/** Two parameter values that a MAVLink float can't tell apart. */
export function sameValue(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 1e-6 + 1e-9;
}

/** Can these changes be written? Values outside the hard limits never are. */
export const blocked = (changes: Change[]) =>
  changes.some((c) => c.flags.includes("hard"));

/**
 * Whether the vehicle uses this change only once it has restarted. `booted` is
 * the value it started with (lib/frameReboot.ts), when known: going back to
 * that one before a restart needs none.
 */
export function waitsForReboot(c: Pick<Change, "def" | "from" | "to">, booted?: number): boolean {
  const was = booted ?? c.from;
  return c.def.boot === "always" ? c.to !== was : c.def.boot === "on" && was === 0 && c.to !== 0;
}

/** Shown value of a change end, for the review list. */
export function shownValue(def: TuneDef, v: number): string {
  // Never fewer digits than the step, never more than a float holds.
  const x = shown(def, v);
  const byStep = Number(x.toFixed(Math.min(6, decimalsFor(def.step))));
  const exact = Number(x.toPrecision(6));
  return String(Math.abs(exact - byStep) > 1e-9 ? exact : byStep);
}

/** The relative change in percent, or undefined from zero. */
export function pctChange(from: number, to: number): number | undefined {
  return from === 0 ? undefined : ((to - from) / Math.abs(from)) * 100;
}

/** Values the notch page writes that no tuning page shows: batch logging for the analysis. */
export const NOTCH_LOGGING: TuneSection[] = [
  {
    id: "notchLogging",
    defs: [
      d("INS_LOG_BAT_MASK", "logBatMask", 1, [0, 7], undefined, {
        bits: [0, 1, 2],
        boot: "always",
      }),
      d("INS_LOG_BAT_OPT", "logBatOpt", 1, [0, 7], undefined, {
        bits: [0, 1, 2],
      }),
    ],
  },
];

/**
 * Values the initial tune calculator writes that no tuning page shows, and the
 * QuadPlane (Q_A_, Q_M_, Q_P_) copies of the Copter ones. Names a page
 * already defines keep that page's definition.
 */
// ArduPilot documents 0–1800 °/s² (yaw 0–720) as the usual range; small
// quads can want more, so only twice that is refused.
const accel = (name: string, key: string, hi: number, lo: number) =>
  d(name, key, 1, [0, 2 * hi], [lo, hi], { scale: 0.01, unit: "°/s²" });
const motor = (m: string): TuneDef[] => [
  d(`${m}_THST_EXPO`, "thrustExpo", 0.01, [-1, 1], [0.2, 0.8]),
  d(`${m}_THST_HOVER`, "hover", 1, [12.5, 68.75], [15, 60], { unit: "%", scale: 100 }),
  d(`${m}_PWM_MIN`, "pwmMin", 1, [0, 2000], [900, 1200], { unit: "µs" }),
  d(`${m}_PWM_MAX`, "pwmMax", 1, [0, 2200], [1800, 2100], { unit: "µs" }),
  d(`${m}_BAT_VOLT_MAX`, "batVoltMax", 0.01, [0, 150], [3.5, 60], { unit: "V" }),
  d(`${m}_BAT_VOLT_MIN`, "batVoltMin", 0.01, [0, 150], [2.5, 50], { unit: "V" }),
];
const atc = (a: string): TuneDef[] => [
  accel(`${a}_ACCEL_R_MAX`, "accelRoll", 1800, 100),
  accel(`${a}_ACCEL_P_MAX`, "accelPitch", 1800, 100),
  accel(`${a}_ACCEL_Y_MAX`, "accelYaw", 720, 50),
  d(`${a}_THR_MIX_MAN`, "thrMixMan", 0.05, [0.1, 0.9], [0.1, 0.5]),
  d(`${a}_RAT_RLL_FILT`, "rateFilt", 1, [0, 500], [5, 100], { unit: "Hz" }),
  d(`${a}_RAT_PIT_FILT`, "rateFilt", 1, [0, 500], [5, 100], { unit: "Hz" }),
  d(`${a}_RAT_YAW_FILT`, "rateFilt", 1, [0, 500], [1, 100], { unit: "Hz" }),
];
export const INITIAL_TUNE: TuneSection[] = [
  {
    id: "initialTune",
    defs: [
      ...atc("ATC"),
      ...atc("Q_A"),
      ...motor("MOT"),
      ...motor("Q_M"),
      d("ACRO_YAW_P", "acroYawP", 0.01, [0, 10], [0.5, 4.5]),
      d("ACRO_Y_RATE", "acroYRate", 1, [1, 360], [10, 360], { unit: "°/s" }),
      d("BATT_ARM_VOLT", "battArm", 0.01, [0, 150], undefined, { unit: "V" }),
      d("BATT_LOW_VOLT", "battLow", 0.01, [0, 150], undefined, { unit: "V" }),
      d("BATT_CRT_VOLT", "battCrit", 0.01, [0, 150], undefined, { unit: "V" }),
      d("BATT_FS_LOW_ACT", "fsLowAct", 1, [0, 7], undefined, { options: [0, 1, 2, 3, 4, 5, 6, 7] }),
      d("BATT_FS_CRT_ACT", "fsCrtAct", 1, [0, 7], undefined, { options: [0, 1, 2, 3, 4, 5, 6, 7] }),
      d("FENCE_ENABLE", "fenceEnable", 1, [0, 3], undefined, { options: [0, 1, 2, 3] }),
      d("FENCE_TYPE", "fenceType", 1, [0, 15], undefined, { bits: [0, 1, 2, 3] }),
      d("FENCE_ACTION", "fenceAction", 1, [0, 8], undefined, { options: [0, 1, 2, 3, 4, 5, 6, 7, 8] }),
      d("FENCE_ALT_MAX", "fenceAltMax", 1, [10, 1000], undefined, { unit: "m" }),
      d("FENCE_RADIUS", "fenceRadius", 1, [30, 10000], undefined, { unit: "m" }),
      d("Q_P_ACCZ_P", "acczP", 0.005, [0, 3], [0.1, 1.5]),
      d("Q_P_ACCZ_I", "acczI", 0.005, [0, 3], [0.1, 2]),
    ],
  },
];

const BY_NAME = new Map<string, TuneDef>();
for (const s of [...BASIC, ...EXTRA, ...NOTCH_LOGGING, ...INITIAL_TUNE])
  for (const x of s.defs) if (!BY_NAME.has(x.name)) BY_NAME.set(x.name, x);
for (const tb of PID_TABLES)
  for (const row of tb.rows)
    for (const term of row.terms) {
      const n = cellName(row, term)!;
      if (!BY_NAME.has(n)) BY_NAME.set(n, cellDef(n, term));
    }

/**
 * The definition of any value the tuning pages edit. Linked values (roll and
 * pitch sensitivity together) only come along for edits made on the basic
 * page, which says so on the row; a single table cell writes just itself.
 */
export function defFor(name: string, withLinks = false): TuneDef | undefined {
  const d = BY_NAME.get(name);
  if (!d || withLinks || !d.links) return d;
  return { ...d, links: undefined };
}

/** What a flag's text says about the range; many settings have no unit. */
export function flagRange(def: TuneDef, unit = def.unit) {
  const [lo, hi] = def.safe ?? def.hard;
  return { lo, hi: unit ? `${hi} ${unit}` : hi };
}
