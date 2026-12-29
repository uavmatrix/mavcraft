// Harmonic notch setup from a log (Setup > Tuning > Notch filter): the gyro
// noise spectrum before and after the filters, a suggested notch, and the
// estimate of what any edited setting would do. The spectra, the suggestion
// and the filter model are in the core (mavcraft_core::review::notch); writing
// goes through the tuning review like every other tuning change.
import { invoke } from "./vehicleInvoke";
import { create } from "zustand";
import { paramValue } from "./paramNames";

export interface NotchParams {
  enable: boolean;
  mode: number;
  freq: number;
  bw: number;
  att: number;
  ref: number;
  hmncs: number;
  opts: number;
  fm_rat: number;
}

export interface FilterSet {
  gyro_lpf: number;
  notches: NotchParams[];
}

/** Amplitude, deg/s, per bin of `bin_hz` from 0 Hz. */
export interface Spectrum {
  x: number[];
  y: number[];
  z: number[];
}

export interface NotchPoint {
  t: number;
  throttle?: number;
  esc_hz?: number;
  peak_hz: number;
  amp: number;
  clear: boolean;
}

export type Tracking = "throttle" | "esc" | "fixed";

export interface Suggestion {
  tracking: Tracking;
  notch: NotchParams;
  hover_hz: number;
  hover_throttle?: number;
  harmonics: number[];
  params: [string, number][];
}

export type Finding =
  | { kind: "peak"; hz: number; db: number }
  | { kind: "no_peak"; rms: number }
  | { kind: "harmonic"; n: number; hz: number }
  | { kind: "other_peak"; hz: number; db: number }
  | { kind: "fixed_frequency"; hz: number }
  | { kind: "esc_match"; ratio: number }
  | { kind: "no_throttle" }
  | { kind: "short_flight"; windows: number }
  | { kind: "not_flying" }
  | { kind: "post_only" }
  | { kind: "at_peak"; logged_db: number; suggested_db: number };

export interface NotchSource {
  kind: "batch" | "raw";
  imu: number;
  imus: number[];
  rate_hz: number;
  window: number;
  windows: number;
  flight_windows: number;
  post: boolean;
  post_only: boolean;
}

export interface Analysis {
  source: NotchSource;
  bin_hz: number;
  bins: number;
  pre: Spectrum;
  post: Spectrum | null;
  logged: FilterSet;
  logged_est: Spectrum;
  suggestion: Suggestion | null;
  suggested_est: Spectrum | null;
  points: NotchPoint[];
  findings: Finding[];
  rms_pre: number;
  rms_logged: number;
  rms_suggested: number | null;
}

export interface Estimate {
  spectrum: Spectrum;
  rms: number;
}

export const notchApi = {
  pick: () => invoke<string | null>("review_pick", { dir: null }),
  open: (path: string, imu?: number) => invoke<Analysis>("notch_open", { path, imu: imu ?? null }),
  estimate: (set: FilterSet) => invoke<Estimate>("notch_estimate", { set }),
  close: () => invoke<void>("notch_close"),
};

/** Notch modes, as INS_HNTCH_MODE numbers them. */
export const MODE = { fixed: 0, throttle: 1, rpm: 2, esc: 3, fft: 4, rpm2: 5 } as const;

/** Parameters the page writes, in order: ENABLE first (the rest appear once it is set). */
export const NOTCH_FIELDS = ["ENABLE", "MODE", "FREQ", "BW", "ATT", "REF", "HMNCS"] as const;
export type NotchField = (typeof NOTCH_FIELDS)[number];
export const PREFIX = "INS_HNTCH_";

/** Batch logging for this page: IMU 1, samples before and after the filters. */
export const LOGGING: [string, number][] = [
  ["INS_LOG_BAT_MASK", 1],
  ["INS_LOG_BAT_OPT", 4],
];

export type Axis = "rp" | "x" | "y" | "z";

/** One axis of a spectrum, or roll and pitch together. */
export function axisOf(s: Spectrum, axis: Axis): number[] {
  if (axis !== "rp") return s[axis];
  return s.x.map((v, i) => (v + s.y[i]) / 2);
}

export const toDb = (a: number) => 20 * Math.log10(Math.max(a, 1e-4));

/** The value a notch field takes from `p`. */
export function fieldValue(p: NotchParams, f: NotchField): number {
  switch (f) {
    case "ENABLE":
      return p.enable ? 1 : 0;
    case "MODE":
      return p.mode;
    case "FREQ":
      return p.freq;
    case "BW":
      return p.bw;
    case "ATT":
      return p.att;
    case "REF":
      return p.ref;
    case "HMNCS":
      return p.hmncs;
  }
}

export function withField(p: NotchParams, f: NotchField, v: number): NotchParams {
  switch (f) {
    case "ENABLE":
      return { ...p, enable: v > 0.5 };
    case "MODE":
      return { ...p, mode: Math.round(v) };
    case "FREQ":
      return { ...p, freq: v };
    case "BW":
      return { ...p, bw: v };
    case "ATT":
      return { ...p, att: v };
    case "REF":
      return { ...p, ref: v };
    case "HMNCS":
      return { ...p, hmncs: Math.round(v) };
  }
}

/** Harmonic numbers (1 = fundamental) set in a HMNCS bitmask. */
export function harmonicsOf(mask: number): number[] {
  const out: number[] = [];
  for (let h = 1; h <= 8; h++) if (mask & (1 << (h - 1))) out.push(h);
  return out;
}

function median(v: number[]): number | undefined {
  if (!v.length) return undefined;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/**
 * Where a notch sits while hovering, for drawing it on the spectrum: each
 * harmonic's centre and bandwidth (the bandwidth scales with the harmonic).
 */
export function notchMarks(
  p: NotchParams,
  a: Pick<Analysis, "points" | "suggestion">,
): { h: number; hz: number; bw: number }[] {
  if (!p.enable) return [];
  const hoverThr = a.suggestion?.hover_throttle ?? median(a.points.flatMap((x) => (x.throttle !== undefined ? [x.throttle] : [])));
  const esc = median(a.points.flatMap((x) => (x.esc_hz !== undefined ? [x.esc_hz] : [])));
  let base = p.freq;
  if (p.mode === MODE.throttle && hoverThr !== undefined && p.ref > 0) base = p.freq * Math.sqrt(Math.max(hoverThr, 0) / p.ref);
  else if (p.mode === MODE.esc && esc !== undefined) base = esc * p.ref;
  base = Math.max(base, p.freq * (p.fm_rat || 1));
  return harmonicsOf(p.hmncs).map((h) => ({ h, hz: base * h, bw: p.bw * h }));
}

type Params = Record<string, { value: number } | undefined>;

/** The vehicle's notch 1 settings, or undefined when the vehicle doesn't have them. */
export function vehicleNotch(params: Params, fw?: string | null): NotchParams | undefined {
  const g = (n: string) => paramValue(params, PREFIX + n, fw);
  const enable = g("ENABLE");
  if (enable === undefined) return undefined;
  return {
    enable: enable > 0.5,
    mode: g("MODE") ?? 1,
    freq: g("FREQ") ?? 80,
    bw: g("BW") ?? 40,
    att: g("ATT") ?? 40,
    ref: g("REF") ?? 0,
    hmncs: g("HMNCS") ?? 3,
    opts: g("OPTS") ?? 0,
    fm_rat: g("FM_RAT") ?? 1,
  };
}

export type WriteStep = "none" | "enable" | "values" | "done";

/**
 * What writing `draft` takes on this vehicle: the notch must be turned on
 * (and the autopilot rebooted) before its other parameters exist; then the
 * values that differ are written.
 */
export function writePlan(
  draft: NotchParams,
  params: Params,
  fw?: string | null,
): { step: WriteStep; values: [string, number][] } {
  const has = (n: string) => paramValue(params, PREFIX + n, fw) !== undefined;
  if (!has("ENABLE")) return { step: "none", values: [] };
  if (!has("FREQ")) return { step: "enable", values: [[PREFIX + "ENABLE", 1]] };
  const values: [string, number][] = [];
  for (const f of NOTCH_FIELDS) {
    const name = PREFIX + f;
    const cur = paramValue(params, name, fw);
    const to = fieldValue(draft, f);
    if (cur === undefined || Math.abs(cur - to) > 1e-6 * Math.max(1, Math.abs(to))) values.push([name, to]);
  }
  return { step: values.length ? "values" : "done", values };
}

/** Logging changes still needed for the next flight to be readable here. */
export function loggingPlan(params: Params, fw?: string | null): [string, number][] {
  return LOGGING.filter(([n, v]) => {
    const cur = paramValue(params, n, fw);
    if (cur === undefined) return false;
    if (n === "INS_LOG_BAT_MASK") return cur === 0;
    return cur !== v;
  }).map(([n, v]) => [n, n === "INS_LOG_BAT_MASK" ? 1 : v]);
}

/** Whether to offer a reboot after setting up logging: the logging values are
 *  on the vehicle (nothing left to write) and they were written from this page
 *  for this drone since its last reboot. Pure. */
export function loggingNeedsReboot(rebootFor: number[], sysid: number | undefined, todo: [string, number][], known: boolean): boolean {
  return known && todo.length === 0 && sysid !== undefined && rebootFor.includes(sysid);
}

/**
 * ArduPilot sets its harmonic filters up at boot: a new INS_HNTCH_HMNCS is
 * stored at once but used only after a reboot. `running` keeps, per drone, the
 * harmonics it had before this page first changed them since its last reboot.
 * Notes the value `now` for `sysid` unless one is noted already. Pure.
 */
export function noteRunningHarmonics(running: Record<number, number>, sysid: number | undefined, now: number | undefined): Record<number, number> {
  if (sysid === undefined || now === undefined || running[sysid] !== undefined) return running;
  return { ...running, [sysid]: now };
}

/** `running` without `sysid`: it rebooted, so it runs what it stores. Pure. */
export function forgetRunningHarmonics(running: Record<number, number>, sysid: number | undefined): Record<number, number> {
  if (sysid === undefined || running[sysid] === undefined) return running;
  const { [sysid]: _gone, ...rest } = running;
  return rest;
}

/** Whether the drone stores other harmonics (`now`) than it runs with until its next reboot. Pure. */
export function harmonicsNeedReboot(running: Record<number, number>, sysid: number | undefined, now: number | undefined): boolean {
  return sysid !== undefined && now !== undefined && running[sysid] !== undefined && running[sysid] !== now;
}

/** `list` with `sysid` added (`on`) or taken out. Pure. */
export function markLoggingReboot(list: number[], sysid: number | undefined, on: boolean): number[] {
  if (sysid === undefined) return list;
  if (on) return list.includes(sysid) ? list : [...list, sysid];
  return list.includes(sysid) ? list.filter((x) => x !== sysid) : list;
}

/** The filter set to estimate: the log's, with notch 1 replaced by `draft`. */
export function withDraft(logged: FilterSet, draft: NotchParams): FilterSet {
  const notches = [...logged.notches];
  notches[0] = draft;
  return { ...logged, notches };
}

interface NotchStore {
  path: string | null;
  analysis: Analysis | null;
  loading: boolean;
  error: string | null;
  /** Notch 1 as the operator has it now (starts as the suggestion). */
  draft: NotchParams | null;
  est: Estimate | null;
  axis: Axis;
  /** Frequency axis in log scale. */
  logX: boolean;
  /** Drones whose logging was set up here and still need a reboot to start
   *  batch logging (INS_LOG_BAT_* take effect at boot). */
  loggingRebootFor: number[];
  /** Per drone, the harmonics it runs with until its next reboot (see `noteRunningHarmonics`). */
  runningHarmonics: Record<number, number>;
  set: (p: Partial<NotchStore>) => void;
}

export const useNotch = create<NotchStore>((set) => ({
  path: null,
  analysis: null,
  loading: false,
  error: null,
  draft: null,
  est: null,
  axis: "rp",
  logX: false,
  loggingRebootFor: [],
  runningHarmonics: {},
  set: (p) => set(p),
}));
