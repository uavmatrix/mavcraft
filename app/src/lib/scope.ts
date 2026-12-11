// The live tuning graph's data: what can be plotted, ring buffers that hold
// every sample, and the loop that drains the core's capture. Drawing is in
// components/TuneGraph.tsx and never goes through React state.
import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "./core";
import { definePrefs } from "./prefs";

export interface Series {
  /** `MESSAGE.field`, as the core captures it (PID_TUNING per axis: PID_TUNING#1). */
  key: string;
  /** i18n key under `tuning.graph.s.`, or none for a field picked by hand. */
  label?: string;
  /** Raw to shown (rad → deg). */
  scale?: number;
  unit?: string;
  /** Drawn dashed: a target the other line should follow. */
  target?: boolean;
}

const DEG = 180 / Math.PI;

/** PID_TUNING axes as ArduPilot numbers them. */
export const PID_AXES = {
  roll: 1,
  pitch: 2,
  yaw: 3,
  accz: 4,
  steer: 5,
} as const;
export type PidAxis = keyof typeof PID_AXES;

/** GCS_PID_MASK bit for each axis (ArduPilot: Copter/Plane bits 0-3, Rover steering bit 0). */
export function pidMaskBit(
  axis: PidAxis,
  vehicleClass?: string | null,
): number {
  if (vehicleClass === "rover" || vehicleClass === "boat")
    return axis === "steer" ? 0 : axis === "accz" ? 1 : -1;
  return { roll: 0, pitch: 1, yaw: 2, accz: 3, steer: -1 }[axis];
}

const pid = (
  axis: PidAxis,
  field: string,
  label: string,
  more: Partial<Series> = {},
): Series => ({
  key: `PID_TUNING#${PID_AXES[axis]}.${field}`,
  label,
  ...more,
});

export interface Preset {
  id: string;
  series: Series[];
  /** The PID_TUNING axis it needs switched on, if any. */
  axis?: PidAxis;
  fw?: "ardupilot" | "px4";
  classes?: string[];
}

const COPTERISH = ["copter", "heli", "vtol", "plane", "other"];
const ROVERISH = ["rover", "boat"];

/** Ready-made sets of values for common tuning jobs. */
export const PRESETS: Preset[] = [
  ...(["roll", "pitch", "yaw"] as const).map(
    (a): Preset => ({
      id: `${a}Rate`,
      axis: a,
      fw: "ardupilot",
      classes: COPTERISH,
      series: [
        pid(a, "desired", "desired", { unit: "°/s", target: true }),
        pid(a, "achieved", "achieved", { unit: "°/s" }),
      ],
    }),
  ),
  ...(["roll", "pitch", "yaw"] as const).map(
    (a): Preset => ({
      id: `${a}Terms`,
      axis: a,
      fw: "ardupilot",
      classes: COPTERISH,
      series: [
        pid(a, "P", "p"),
        pid(a, "I", "i"),
        pid(a, "D", "d"),
        pid(a, "FF", "ff"),
      ],
    }),
  ),
  {
    id: "attitude",
    series: [
      {
        key: "NAV_CONTROLLER_OUTPUT.nav_roll",
        label: "rollTarget",
        unit: "°",
        target: true,
      },
      { key: "ATTITUDE.roll", label: "roll", scale: DEG, unit: "°" },
      {
        key: "NAV_CONTROLLER_OUTPUT.nav_pitch",
        label: "pitchTarget",
        unit: "°",
        target: true,
      },
      { key: "ATTITUDE.pitch", label: "pitch", scale: DEG, unit: "°" },
    ],
    fw: "ardupilot",
  },
  {
    id: "gyro",
    series: [
      { key: "ATTITUDE.rollspeed", label: "rollRate", scale: DEG, unit: "°/s" },
      {
        key: "ATTITUDE.pitchspeed",
        label: "pitchRate",
        scale: DEG,
        unit: "°/s",
      },
      { key: "ATTITUDE.yawspeed", label: "yawRate", scale: DEG, unit: "°/s" },
    ],
  },
  {
    id: "px4Rates",
    fw: "px4",
    series: [
      {
        key: "ATTITUDE_TARGET.body_roll_rate",
        label: "rollTargetRate",
        scale: DEG,
        unit: "°/s",
        target: true,
      },
      { key: "ATTITUDE.rollspeed", label: "rollRate", scale: DEG, unit: "°/s" },
      {
        key: "ATTITUDE_TARGET.body_pitch_rate",
        label: "pitchTargetRate",
        scale: DEG,
        unit: "°/s",
        target: true,
      },
      {
        key: "ATTITUDE.pitchspeed",
        label: "pitchRate",
        scale: DEG,
        unit: "°/s",
      },
    ],
  },
  {
    id: "accz",
    axis: "accz",
    fw: "ardupilot",
    classes: COPTERISH,
    series: [
      pid("accz", "desired", "desired", { target: true }),
      pid("accz", "achieved", "achieved"),
    ],
  },
  {
    id: "steer",
    axis: "steer",
    fw: "ardupilot",
    classes: ROVERISH,
    series: [
      pid("steer", "desired", "desired", { unit: "°/s", target: true }),
      pid("steer", "achieved", "achieved", { unit: "°/s" }),
    ],
  },
  {
    id: "vibration",
    series: [
      { key: "VIBRATION.vibration_x", label: "vibeX", unit: "m/s²" },
      { key: "VIBRATION.vibration_y", label: "vibeY", unit: "m/s²" },
      { key: "VIBRATION.vibration_z", label: "vibeZ", unit: "m/s²" },
    ],
  },
];

/** The presets that make sense for this vehicle. */
export function presetsFor(
  fw?: string | null,
  vehicleClass?: string | null,
): Preset[] {
  return PRESETS.filter(
    (p) =>
      (!p.fw || !fw || p.fw === fw) &&
      (!p.classes || !vehicleClass || p.classes.includes(vehicleClass)),
  );
}

/** At most this many lines on one graph. */
export const MAX_SERIES = 8;

export const useScopePrefs = definePrefs("tuneGraph", {
  preset: "rollRate",
  /** Fields picked by hand, `MESSAGE.field`. */
  custom: [] as string[],
  /** Seconds across the graph. */
  span: 10,
  /** Rate asked of the vehicle for every graphed message. */
  hz: 25,
});

// ---------------------------------------------------------------- buffers

/**
 * A fixed-size ring of (time, value) samples. Old samples are overwritten,
 * nothing is allocated per sample.
 */
export class Ring {
  readonly t: Float64Array;
  readonly v: Float32Array;
  /** Index of the next write. */
  head = 0;
  size = 0;
  constructor(readonly cap: number) {
    this.t = new Float64Array(cap);
    this.v = new Float32Array(cap);
  }
  push(t: number, v: number) {
    this.t[this.head] = t;
    this.v[this.head] = v;
    this.head = (this.head + 1) % this.cap;
    if (this.size < this.cap) this.size++;
  }
  /** The i-th oldest sample's index in the arrays. */
  at(i: number): number {
    return (this.head - this.size + i + this.cap) % this.cap;
  }
  clear() {
    this.head = 0;
    this.size = 0;
  }
  /** Index (0 = oldest) of the first sample at or after `t`. */
  lowerBound(t: number): number {
    let lo = 0;
    let hi = this.size;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.t[this.at(mid)] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  /** Value nearest to time `t`, within `tol` seconds. */
  nearest(t: number, tol: number): number | undefined {
    if (!this.size) return undefined;
    const i = this.lowerBound(t);
    let best = -1;
    for (const j of [i - 1, i]) {
      if (j < 0 || j >= this.size) continue;
      if (
        best < 0 ||
        Math.abs(this.t[this.at(j)] - t) < Math.abs(this.t[this.at(best)] - t)
      )
        best = j;
    }
    if (best < 0 || Math.abs(this.t[this.at(best)] - t) > tol) return undefined;
    return this.v[this.at(best)];
  }
  last(): number | undefined {
    return this.size ? this.v[this.at(this.size - 1)] : undefined;
  }
  /**
   * Typical seconds between samples: the median of the last `n` gaps, so
   * one late packet doesn't move it. Undefined with fewer than 3 samples.
   */
  interval(n = 32): number | undefined {
    const m = Math.min(n, this.size - 1);
    if (m < 2) return undefined;
    const d: number[] = [];
    for (let i = this.size - m; i < this.size; i++)
      d.push(this.t[this.at(i)] - this.t[this.at(i - 1)]);
    d.sort((a, b) => a - b);
    return d[d.length >> 1];
  }
}

/**
 * The gap that breaks a line: a few of the stream's own intervals, never
 * under a second, so a 1 Hz stream with some jitter stays one line while a
 * real dropout still shows.
 */
export function gapLimit(interval: number | undefined): number {
  return Math.max(1, (interval ?? 0) * 3);
}

/** Five minutes at 100 Hz. */
export const RING_CAP = 30_000;

/** Add one drained batch (`[t, v, t, v, ...]`, raw) to a ring, scaled. */
export function feed(ring: Ring, flat: ArrayLike<number>, scale = 1) {
  for (let i = 0; i + 1 < flat.length; i += 2)
    ring.push(flat[i], flat[i + 1] * scale);
}

/**
 * Root-mean-square difference between a target and what followed it over
 * [t0, t1], sampling the target at the follower's times. How well a loop
 * tracks, in one number.
 */
export function trackingRms(
  target: Ring,
  actual: Ring,
  t0: number,
  t1: number,
  tol = 0.1,
): number | undefined {
  let sum = 0;
  let n = 0;
  for (let i = actual.lowerBound(t0); i < actual.size; i++) {
    const k = actual.at(i);
    const t = actual.t[k];
    if (t > t1) break;
    const want = target.nearest(t, tol);
    if (want === undefined) continue;
    const e = want - actual.v[k];
    sum += e * e;
    n++;
  }
  return n ? Math.sqrt(sum / n) : undefined;
}

/** Min and max of each pixel column, for drawing many samples per pixel. */
export function envelope(
  ring: Ring,
  t0: number,
  t1: number,
  cols: number,
  out: Float32Array,
): number {
  // out: [min, max] per column; NaN where empty. Returns samples seen.
  out.fill(NaN);
  let n = 0;
  const span = t1 - t0;
  for (let i = Math.max(0, ring.lowerBound(t0) - 1); i < ring.size; i++) {
    const k = ring.at(i);
    const t = ring.t[k];
    if (t > t1) break;
    const c = Math.min(
      cols - 1,
      Math.max(0, Math.floor(((t - t0) / span) * cols)),
    );
    const v = ring.v[k];
    const lo = out[c * 2];
    if (!(lo <= v)) out[c * 2] = v;
    const hi = out[c * 2 + 1];
    if (!(hi >= v)) out[c * 2 + 1] = v;
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- core

interface ScopeData {
  now: number;
  series: number[][];
}

export const scopeWatch = (keys: string[], hz?: number) =>
  inTauri ? invoke<void>("scope_watch", { keys, hz }) : Promise.resolve();
export const scopeDrain = (): Promise<ScopeData> =>
  inTauri
    ? invoke<ScopeData>("scope_drain")
    : Promise.resolve({ now: 0, series: [] });
