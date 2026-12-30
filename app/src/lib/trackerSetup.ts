// Setup › Optional hardware › Antenna tracker: which AntennaTracker parameters
// the page reads, where its pan and tilt servos are, and the small checks the
// page makes before it writes or moves anything. Pure, so it is tested alone.

/** AntennaTracker's servo functions (SRV_Channel k_tracker_yaw / k_tracker_pitch). */
export const YAW_FUNCTION = 71;
export const PITCH_FUNCTION = 72;

export type Axis = "yaw" | "pitch";
export const AXES: Axis[] = ["yaw", "pitch"];

const OUTPUTS = Array.from({ length: 16 }, (_, i) => i + 1);

/** Everything the page shows, except the per-output PWM limits (read once the outputs are known). */
export const TRACKER_PARAMS = [
  "SERVO_YAW_TYPE",
  "SERVO_PITCH_TYPE",
  "YAW_RANGE",
  "PITCH_MIN",
  "PITCH_MAX",
  "YAW_TRIM",
  "PITCH_TRIM",
  "YAW_SLEW_TIME",
  "PITCH_SLEW_TIME",
  "MIN_REVERSE_TIME",
  "SCAN_SPEED_YAW",
  "SCAN_SPEED_PIT",
  "ONOFF_YAW_RATE",
  "ONOFF_PITCH_RATE",
  "ONOFF_YAW_MINT",
  "ONOFF_PITCH_MINT",
  "YAW2SRV_P",
  "YAW2SRV_I",
  "YAW2SRV_D",
  "YAW2SRV_IMAX",
  "PITCH2SRV_P",
  "PITCH2SRV_I",
  "PITCH2SRV_D",
  "PITCH2SRV_IMAX",
  "DISTANCE_MIN",
  "ALT_SOURCE",
  "STARTUP_DELAY",
  ...OUTPUTS.map((n) => `SERVO${n}_FUNCTION`),
];

/** The PWM limits of one output. */
export const outputParams = (n: number) => [`SERVO${n}_MIN`, `SERVO${n}_MAX`, `SERVO${n}_TRIM`, `SERVO${n}_REVERSED`];

export type TrackerParams = Record<string, number>;

/** The output that drives an axis (the first with its function), or null. */
export function outputOf(p: TrackerParams, axis: Axis): number | null {
  const fn = axis === "yaw" ? YAW_FUNCTION : PITCH_FUNCTION;
  return OUTPUTS.find((n) => p[`SERVO${n}_FUNCTION`] === fn) ?? null;
}

/** Outputs the tracker has (it reported their function). */
export const outputsOf = (p: TrackerParams) => OUTPUTS.filter((n) => p[`SERVO${n}_FUNCTION`] !== undefined);

/** Parameter names per axis: [servo type, P, I, D, IMAX, trim, slew time, scan speed, on/off rate, on/off min time]. */
export const AXIS_PARAMS: Record<Axis, { type: string; p: string; i: string; d: string; imax: string; trim: string; slew: string; scan: string; onoffRate: string; onoffMinT: string }> = {
  yaw: { type: "SERVO_YAW_TYPE", p: "YAW2SRV_P", i: "YAW2SRV_I", d: "YAW2SRV_D", imax: "YAW2SRV_IMAX", trim: "YAW_TRIM", slew: "YAW_SLEW_TIME", scan: "SCAN_SPEED_YAW", onoffRate: "ONOFF_YAW_RATE", onoffMinT: "ONOFF_YAW_MINT" },
  pitch: { type: "SERVO_PITCH_TYPE", p: "PITCH2SRV_P", i: "PITCH2SRV_I", d: "PITCH2SRV_D", imax: "PITCH2SRV_IMAX", trim: "PITCH_TRIM", slew: "PITCH_SLEW_TIME", scan: "SCAN_SPEED_PIT", onoffRate: "ONOFF_PITCH_RATE", onoffMinT: "ONOFF_PITCH_MINT" },
};

/** The writes that move an axis to another output: the new output takes the
 *  function, and the old one (if any) is set back to "disabled". */
export function moveOutput(p: TrackerParams, axis: Axis, to: number): { name: string; value: number }[] {
  const from = outputOf(p, axis);
  if (from === to) return [];
  const fn = axis === "yaw" ? YAW_FUNCTION : PITCH_FUNCTION;
  const out = [{ name: `SERVO${to}_FUNCTION`, value: fn }];
  if (from !== null) out.push({ name: `SERVO${from}_FUNCTION`, value: 0 });
  return out;
}

/** Limits of an output, or the usual 1000..2000 around 1500 when unknown.
 *  `known`: the tracker reported min, max and trim (a test move needs them). */
export function pwmLimits(p: TrackerParams, n: number | null): { min: number; max: number; trim: number; reversed: boolean; known: boolean } {
  const has = (k: string) => n !== null && Number.isFinite(p[`SERVO${n}_${k}`]);
  const g = (k: string, d: number) => (has(k) ? p[`SERVO${n}_${k}`] : d);
  return { min: g("MIN", 1000), max: g("MAX", 2000), trim: g("TRIM", 1500), reversed: g("REVERSED", 0) === 1, known: has("MIN") && has("MAX") && has("TRIM") };
}

/** The PWM range a test may use: the output's limits within the core's 800..2200, or null when they don't overlap. */
export function testRange(lim: { min: number; max: number }): { lo: number; hi: number } | null {
  const lo = Math.max(800, Math.min(lim.min, lim.max));
  const hi = Math.min(2200, Math.max(lim.min, lim.max));
  return lo <= hi ? { lo, hi } : null;
}

/** A test PWM kept inside testRange(), or null when there is no such range. */
export function testPwm(pwm: number, lim: { min: number; max: number }): number | null {
  const r = testRange(lim);
  return r ? Math.round(Math.min(r.hi, Math.max(r.lo, pwm))) : null;
}

/** Why PWM limits can't be saved, or null when they can. */
export function limitsProblem(min: number, max: number, trim: number): "order" | "trim" | "range" | null {
  if (![min, max, trim].every((v) => Number.isFinite(v) && v >= 500 && v <= 2500)) return "range";
  if (min >= max) return "order";
  if (trim < min || trim > max) return "trim";
  return null;
}

/** The page's label for a setting that waits for the tracker to restart (TrackerView.waiting). */
export function waitingLabel(name: string): string {
  if (name === "YAW_RANGE") return "tracker.setup.yawRange";
  if (name === "PITCH_MIN") return "tracker.setup.pitchMin";
  if (name === "PITCH_MAX") return "tracker.setup.pitchMax";
  return "tracker.setup.output";
}

type Limits = { min: number; max: number; trim: number };

/** The writes that bring an output's limits from `was` to `now`: only those that changed. */
export function changedLimits(out: number, was: Limits, now: Limits): { name: string; value: number }[] {
  return (["min", "max", "trim"] as const).filter((k) => now[k] !== was[k]).map((k) => ({ name: `SERVO${out}_${k.toUpperCase()}`, value: now[k] }));
}

/** Write values one after the other, up to the first that isn't taken: that one is returned with its error, null when all went in. */
export async function writeInTurn(values: { name: string; value: number }[], write: (name: string, value: number) => Promise<unknown>): Promise<{ name: string; error: unknown } | null> {
  for (const { name, value } of values) {
    try {
      await write(name, value);
    } catch (error) {
      return { name, error };
    }
  }
  return null;
}
