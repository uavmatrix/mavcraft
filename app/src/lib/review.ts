// Log review: open an onboard log (.bin or .ulg), graph its fields with the
// map and timeline in step, the automatic report, KML/GPX export and photo
// geotagging. The parsing and analysis are in the core (mavcraft_core::review);
// this module holds the open log, what is graphed and the shared cursor.
import { invoke } from "./vehicleInvoke";
import { create } from "zustand";
import i18n from "../i18n";
import { inTauri, isCoreError } from "./core";
import { definePrefs } from "./prefs";
import { showGraph } from "./reviewLayout";
import { useApp } from "./store";

export interface FieldInfo {
  name: string;
  unit?: string;
}

export interface MsgInfo {
  key: string;
  name: string;
  instance?: number;
  fields: FieldInfo[];
  count: number;
  rate_hz: number;
}

export type LogEvent =
  | { kind: "armed"; t: number }
  | { kind: "disarmed"; t: number }
  | { kind: "error"; t: number; subsys: number; code: number }
  | { kind: "event"; t: number; id: number }
  | { kind: "text"; t: number; level: number; text: string };

export interface ModeSpan {
  t0: number;
  t1: number;
  name: string;
}

export interface LogInfo {
  /** Which open of the app's one review log this is (see `gen`). */
  generation?: number;
  path: string;
  name: string;
  format: "dataflash" | "ulog" | "tlog";
  size: number;
  firmware: string;
  vehicle: string;
  duration_s: number;
  start_utc_us: number | null;
  messages: MsgInfo[];
  modes: ModeSpan[];
  events: LogEvent[];
  armed: [number, number][];
  params: number;
  stats: { flight_time_s: number; distance_m: number; max_alt_m: number; max_speed_ms: number };
}

export interface Series {
  t: number[];
  v: number[];
  raw: number;
}

/** A field at two moments and between them. */
export interface Measure {
  n: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  a: number | null;
  b: number | null;
}

export interface Track {
  t: number[];
  lat: number[];
  lon: number[];
  alt: number[];
}

export type Status = "na" | "pass" | "warn" | "fail";

export interface Check {
  id: string;
  status: Status;
  reason: string;
  values: Record<string, string | number>;
  t?: number;
  fields: [string, string][];
}

export interface Report {
  overall: Status;
  checks: Check[];
}

export interface Photo {
  path: string;
  name: string;
  taken_us: number | null;
  utc_offset_s: number | null;
  has_gps: boolean;
}

export type GeotagMode = { kind: "triggers"; skip: number } | { kind: "time"; offsetS: number };
export type MatchStatus = "ok" | "noTime" | "outside" | "noTrigger" | "noLogTime";

export interface Matched {
  path: string;
  name: string;
  status: MatchStatus;
  t: number | null;
  lat: number;
  lon: number;
  alt: number;
  yaw: number | null;
  trigger: number | null;
  utc_us: number | null;
}

export interface Preview {
  photos: Matched[];
  triggers: number;
  matched: number;
  suggested_offset_s: number | null;
  log_has_utc: boolean;
}

export interface Written {
  written: number;
  folder: string;
  failed: [string, string][];
}

// The core holds one review log for the whole app; any window can open or
// close it. Every request names the generation of the log this window shows,
// and the core answers review_stale when another window has replaced it.
const gen = () => useReview.getState().info?.generation ?? null;

export const api = {
  pick: (dir?: string) => invoke<string | null>("review_pick", { dir: dir ?? null }),
  open: (path: string) => invoke<LogInfo>("review_open", { path }),
  /** Close this window's log; returns the generation after it. */
  close: () => invoke<number>("review_close", { generation: gen() }),
  series: (series: { key: string; field: string }[], t0: number, t1: number, points: number) =>
    invoke<(Series | null)[]>("review_series", { series, t0, t1, points, generation: gen() }).then(withGaps),
  measure: (series: { key: string; field: string }[], t0: number, t1: number) =>
    invoke<(Measure | null)[]>("review_measure", { series, t0, t1, generation: gen() }),
  /** Every sample of `series` in [t0, t1] as CSV; the file saved, or null. */
  saveCsv: (name: string, series: { key: string; field: string }[], t0: number, t1: number) =>
    invoke<string | null>("review_csv", { name, series, t0, t1, generation: gen() }),
  savePicture: (name: string, png: string) => invoke<string | null>("review_picture", { name, png, generation: gen() }),
  track: (max = 8000) => invoke<Track>("review_track", { max, generation: gen() }),
  report: () => invoke<Report>("review_report", { generation: gen() }),
  params: () => invoke<[string, number][]>("review_params", { generation: gen() }),
  exportPath: (format: "kml" | "gpx") => invoke<boolean>("review_export", { format, generation: gen() }),
  pickPhotos: () => invoke<string | null>("geotag_pick_dir"),
  scan: (dir: string) => invoke<Photo[]>("geotag_scan", { dir }),
  preview: (mode: GeotagMode) =>
    invoke<Preview>("geotag_preview", { mode: mode.kind === "time" ? { kind: "time", offset_s: mode.offsetS } : mode, generation: gen() }),
  write: (inPlace: boolean) => invoke<Written>("geotag_write", { inPlace }),
  thumb: (path: string) => invoke<string | null>("geotag_thumb", { path }),
};

/** A graphed field. */
export interface Plotted {
  key: string;
  field: string;
  axis: "left" | "right";
  color: string;
}

export type YRange = [number, number] | null;
export interface YZoom {
  left: YRange;
  right: YRange;
}
/** One step of the graph's zoom history. */
export interface ZoomState {
  view: [number, number];
  yZoom: YZoom;
}
const NO_Y: YZoom = { left: null, right: null };
const NO_CURSOR = { cursor: null, pin: null, measure: null };

export const TABS = ["graph", "report", "photos", "params"] as const;
export type Tab = (typeof TABS)[number];

interface ReviewStore {
  info: LogInfo | null;
  loading: string | null;
  tab: Tab;
  /** Visible time range, seconds from the log start. */
  view: [number, number];
  /** The shared cursor (graph, map, timeline), or null. */
  cursor: number | null;
  /** The moment kept with a click: the cursor goes back to it when the pointer leaves. */
  pin: number | null;
  /** The two moments being measured (A, B), or null when not measuring. */
  measure: [number | null, number | null] | null;
  /** Value range of each graph axis when zoomed by hand; null = fit the data. */
  yZoom: YZoom;
  /** Earlier zooms, newest last, for Back. */
  zoomBack: ZoomState[];
  plotted: Plotted[];
  track: Track | null;
  report: Report | null;
  set: (p: Partial<ReviewStore>) => void;
}

export const useReview = create<ReviewStore>((set) => ({
  info: null,
  loading: null,
  tab: "graph",
  view: [0, 1],
  cursor: null,
  pin: null,
  measure: null,
  yZoom: { left: null, right: null },
  zoomBack: [],
  plotted: [],
  track: null,
  report: null,
  set: (p) => set(p),
}));

/** Remembered between runs: recently opened logs. */
export const useReviewPrefs = definePrefs("review", { recent: [] as string[] });

// Line colours: UAVmatrix orange first, then hues that stay apart on dark and light.
export const COLORS = ["#f97316", "#38bdf8", "#a3e635", "#e879f9", "#facc15", "#2dd4bf", "#f87171", "#818cf8", "#fb923c", "#94a3b8"];

export function nextColor(used: string[]): string {
  return COLORS.find((c) => !used.includes(c)) ?? COLORS[used.length % COLORS.length];
}

/** Ready-made graphs: of each row, the first message that is in the log with any of the fields. */
export const PRESETS: { id: string; fields: [string[], string[], "left" | "right"][] }[] = [
  {
    id: "attitude",
    fields: [
      [["ATT"], ["Roll", "DesRoll", "Pitch", "DesPitch"], "left"],
      [["vehicle_attitude"], ["roll"], "left"],
      [["vehicle_attitude_setpoint"], ["roll"], "left"],
      [["vehicle_attitude"], ["pitch"], "left"],
      [["vehicle_attitude_setpoint"], ["pitch"], "left"],
      [["ATTITUDE"], ["roll", "pitch"], "left"],
    ],
  },
  {
    id: "vibration",
    fields: [
      [["VIBE"], ["VibeX", "VibeY", "VibeZ"], "left"],
      [["vehicle_imu_status"], ["accel_vibration_metric"], "left"],
      [["VIBRATION"], ["vibration_x", "vibration_y", "vibration_z"], "left"],
    ],
  },
  {
    id: "battery",
    fields: [
      [["BAT", "CURR"], ["Volt"], "left"],
      [["BAT", "CURR"], ["Curr"], "right"],
      [["battery_status"], ["voltage_v"], "left"],
      [["battery_status"], ["current_a"], "right"],
      [["SYS_STATUS"], ["voltage_battery"], "left"],
      [["SYS_STATUS"], ["current_battery"], "right"],
    ],
  },
  {
    id: "gps",
    fields: [
      [["GPS"], ["NSats"], "left"],
      [["GPS"], ["HDop"], "right"],
      [["vehicle_gps_position", "sensor_gps"], ["satellites_used"], "left"],
      [["vehicle_gps_position", "sensor_gps"], ["eph"], "right"],
      [["GPS_RAW_INT"], ["satellites_visible"], "left"],
      [["GPS_RAW_INT"], ["eph"], "right"],
    ],
  },
  {
    id: "altitude",
    fields: [
      // ArduPlane's CTUN has no height; TECS has it, and the height it wants.
      [["CTUN", "TECS"], ["Alt", "DAlt", "BAlt", "h", "hdem"], "left"],
      // PX4's local z points down, so it comes last.
      [["vehicle_global_position", "vehicle_air_data", "vehicle_local_position"], ["alt", "baro_alt_meter", "z"], "left"],
      [["VFR_HUD"], ["alt"], "left"],
    ],
  },
  {
    id: "motors",
    fields: [
      [["RCOU"], ["C1", "C2", "C3", "C4"], "left"],
      // 0 to 1 against microseconds: one of them, or the first is a flat line.
      [
        ["actuator_motors", "actuator_outputs"],
        ["control[0]", "control[1]", "control[2]", "control[3]", "output[0]", "output[1]", "output[2]", "output[3]"],
        "left",
      ],
      [["SERVO_OUTPUT_RAW"], ["servo1_raw", "servo2_raw", "servo3_raw", "servo4_raw"], "left"],
    ],
  },
  {
    id: "ekf",
    fields: [
      [["XKF4", "NKF4"], ["SV", "SP", "SH", "SM"], "left"],
      [["estimator_status"], ["vel_test_ratio", "pos_test_ratio", "hgt_test_ratio", "mag_test_ratio"], "left"],
      [["EKF_STATUS_REPORT"], ["velocity_variance", "pos_horiz_variance", "pos_vert_variance", "compass_variance"], "left"],
    ],
  },
  {
    id: "compass",
    fields: [
      [["MAG"], ["MagX", "MagY", "MagZ"], "left"],
      [["vehicle_magnetometer"], ["magnetometer_ga[0]", "magnetometer_ga[1]", "magnetometer_ga[2]"], "left"],
      [["RAW_IMU"], ["xmag", "ymag", "zmag"], "left"],
    ],
  },
];

/** The fields a preset graphs in this log (first instance of each message). */
export function presetFields(info: Pick<LogInfo, "messages">, id: string): Omit<Plotted, "color">[] {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) return [];
  const out: Omit<Plotted, "color">[] = [];
  for (const [names, fields, axis] of p.fields) {
    const msg = names
      .map((n) => info.messages.filter((m) => m.name === n).sort((a, b) => (a.instance ?? 0) - (b.instance ?? 0))[0])
      .find((m) => m?.fields.some((x) => fields.includes(x.name)));
    if (!msg) continue;
    for (const f of fields) {
      if (msg.fields.some((x) => x.name === f)) out.push({ key: msg.key, field: f, axis });
    }
  }
  return out;
}

/** Presets this log can show. */
export function availablePresets(info: Pick<LogInfo, "messages">): string[] {
  return PRESETS.filter((p) => presetFields(info, p.id).length > 0).map((p) => p.id);
}

/** "1:05:03" or "4:07.5" (log time). */
export function fmtLogTime(s: number, precise = false): string {
  const neg = s < 0;
  s = Math.abs(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const ss = precise ? sec.toFixed(1).padStart(4, "0") : String(Math.floor(sec)).padStart(2, "0");
  return `${neg ? "-" : ""}${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${ss}`;
}

/** Samples without a value (NaN) reach us as null, which counts as 0 on a graph: make them NaN again. */
export function withGaps(series: (Series | null)[]): (Series | null)[] {
  return series.map((s) => s && { ...s, v: s.v.map((v: number | null) => v ?? NaN) });
}

/** Round axis steps: 1, 2, 5 × 10^n, aiming for about `count` ticks. */
export function niceTicks(lo: number, hi: number, count = 5): number[] {
  if (!isFinite(lo) || !isFinite(hi)) return [];
  if (hi <= lo) return [lo];
  const raw = (hi - lo) / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

/** Time-axis ticks in seconds, on round minutes/seconds. */
export function timeTicks(lo: number, hi: number, count = 8): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [];
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = steps.find((s) => span / s <= count) ?? 7200;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(Math.round(v * 10) / 10);
  return out;
}

/** Min and max of the values inside [t0, t1], padded a little; null if none. */
export function rangeOf(series: (Series | null | undefined)[], t0: number, t1: number): [number, number] | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of series) {
    if (!s) continue;
    for (let i = 0; i < s.t.length; i++) {
      if (s.t[i] < t0 || s.t[i] > t1) continue;
      const v = s.v[i];
      if (!isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  if (lo === Infinity) return null;
  if (hi === lo) return [lo - 1, hi + 1];
  const pad = (hi - lo) * 0.06;
  return [lo - pad, hi + pad];
}

/** The value of a series at time t (the sample at or just before it). */
export function valueAt(s: Series | null | undefined, t: number): number | null {
  if (!s || !s.t.length) return null;
  let lo = 0;
  let hi = s.t.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (s.t[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? null : s.v[lo - 1];
}

/** Zoom [t0, t1] by `factor` around `at`, kept inside [0, max] and no tighter than 50 ms. */
export function zoomView([t0, t1]: [number, number], at: number, factor: number, max: number): [number, number] {
  const span = Math.min(Math.max((t1 - t0) * factor, 0.05), max);
  const f = (at - t0) / (t1 - t0 || 1);
  let a = at - span * f;
  let b = a + span;
  if (a < 0) [a, b] = [0, span];
  if (b > max) [a, b] = [max - span, max];
  return [Math.max(0, a), b];
}

/** Pan [t0, t1] by `dt`, kept inside [0, max]. */
export function panView([t0, t1]: [number, number], dt: number, max: number): [number, number] {
  const span = t1 - t0;
  const a = Math.min(Math.max(0, t0 + dt), Math.max(0, max - span));
  return [a, a + span];
}

/** Zoom a value range by `factor` around `at` (no limits: values have none). */
export function zoomRange([lo, hi]: [number, number], at: number, factor: number): [number, number] {
  const f = (at - lo) / (hi - lo || 1);
  const span = Math.max((hi - lo) * factor, Math.abs(at) * 1e-9 + 1e-9);
  const a = at - span * f;
  return [a, a + span];
}

function sameZoom(a: ZoomState, b: ZoomState): boolean {
  const r = (x: YRange, y: YRange) => (x === null || y === null ? x === y : x[0] === y[0] && x[1] === y[1]);
  return a.view[0] === b.view[0] && a.view[1] === b.view[1] && r(a.yZoom.left, b.yZoom.left) && r(a.yZoom.right, b.yZoom.right);
}

const MAX_BACK = 60;
/** Wheel and key steps closer together than this are one step of Back. */
const GESTURE_MS = 450;
let gestureAt = 0;

/**
 * A wheel or key zoom step: the first of a run remembers the zoom for Back,
 * the rest join it. Back, Whole flight and any other zoom end the run.
 */
export function zoomGesture() {
  const now = performance.now();
  if (now - gestureAt > GESTURE_MS) pushZoom();
  gestureAt = now;
}

/** Remember the current zoom so Back can return to it. Call before a zoom or pan starts. */
export function pushZoom() {
  const st = useReview.getState();
  const cur: ZoomState = { view: st.view, yZoom: st.yZoom };
  const top = st.zoomBack[st.zoomBack.length - 1];
  if (top && sameZoom(top, cur)) return;
  st.set({ zoomBack: [...st.zoomBack.slice(-(MAX_BACK - 1)), cur] });
}

/** Zoom the graph to a new range, keeping the old one for Back. */
export function zoomTo(p: Partial<ZoomState>) {
  const st = useReview.getState();
  const next: ZoomState = { view: p.view ?? st.view, yZoom: p.yZoom ?? st.yZoom };
  gestureAt = 0;
  if (sameZoom(next, { view: st.view, yZoom: st.yZoom })) return;
  pushZoom();
  st.set(next);
}

/** Back to the zoom before the last one. */
export function zoomBackStep(): boolean {
  const st = useReview.getState();
  gestureAt = 0;
  const prev = st.zoomBack[st.zoomBack.length - 1];
  if (!prev) return false;
  st.set({ ...prev, zoomBack: st.zoomBack.slice(0, -1) });
  return true;
}

/** The whole log, with the value axes fitted to the data. */
export function zoomReset() {
  const st = useReview.getState();
  zoomTo({ view: [0, Math.max(st.info?.duration_s ?? 1, 1)], yZoom: NO_Y });
}

/** The nearest point of the track to (lat, lon), as its time. */
export function nearestOnTrack(tr: Track, lat: number, lon: number): number | null {
  let best = -1;
  let bd = Infinity;
  const k = Math.cos((lat * Math.PI) / 180);
  for (let i = 0; i < tr.t.length; i++) {
    const dy = tr.lat[i] - lat;
    const dx = (tr.lon[i] - lon) * k;
    const d = dx * dx + dy * dy;
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best < 0 ? null : tr.t[best];
}

/** Position on the track at time t (interpolated), or null outside it. */
export function trackAt(tr: Track, t: number): [number, number] | null {
  const n = tr.t.length;
  if (!n || t < tr.t[0] || t > tr.t[n - 1]) return null;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (tr.t[mid] <= t) lo = mid;
    else hi = mid;
  }
  const f = tr.t[hi] > tr.t[lo] ? (t - tr.t[lo]) / (tr.t[hi] - tr.t[lo]) : 0;
  return [tr.lat[lo] + (tr.lat[hi] - tr.lat[lo]) * f, tr.lon[lo] + (tr.lon[hi] - tr.lon[lo]) * f];
}

/** Severity of an event for the timeline: 0 info, 1 warning, 2 error. */
export function eventSeverity(e: LogEvent): 0 | 1 | 2 {
  switch (e.kind) {
    case "error":
      return e.code === 0 ? 0 : 2;
    case "text":
      return e.level <= 3 ? 2 : e.level === 4 ? 1 : 0;
    default:
      return 0;
  }
}

/** Plain words for an event. */
export function eventText(e: LogEvent): string {
  const t = i18n.t.bind(i18n);
  switch (e.kind) {
    case "armed":
      return t("review.ev.armed");
    case "disarmed":
      return t("review.ev.disarmed");
    case "error": {
      const sub = i18n.exists(`review.subsys.${e.subsys}`) ? t(`review.subsys.${e.subsys}`) : t("review.subsys.other", { n: e.subsys });
      return e.code === 0 ? t("review.ev.errorCleared", { sub }) : t("review.ev.error", { sub, code: e.code });
    }
    case "event":
      return i18n.exists(`review.evId.${e.id}`) ? t(`review.evId.${e.id}`) : t("review.ev.event", { id: e.id });
    case "text":
      return e.text;
  }
}

/** Plain words for a failed review call. */
export function reviewError(e: unknown): string {
  if (isCoreError(e)) {
    const key = `review.errors.${e.code.replace(/^review_/, "")}`;
    if (i18n.exists(key)) return i18n.t(key);
    return e.detail ? `${e.code}: ${String(e.detail)}` : e.code;
  }
  return String(e);
}

/** Why a photo wasn't written: the core's own reasons in the user's language, a system error as it came. */
export function photoError(reason: string): string {
  const key = `review.geo.reason.${reason}`;
  return /^\w+$/.test(reason) && i18n.exists(key) ? i18n.t(key) : reason;
}

async function guarded<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    // Another window opened a log in its place: show the list, not that log under this one's name.
    if (isCoreError(e) && e.code === "review_stale") useReview.getState().set({ info: null, track: null, report: null, plotted: [], ...NO_CURSOR });
    useApp.getState().toast("error", reviewError(e));
    return undefined;
  }
}

// A window that opens or closes the review log (the main window, or a
// popped-out Logs or Review page) tells the others with the new generation.
// A window showing an older one goes back to its log list instead of asking
// the core about a log it no longer has, even when it is the same file (the
// geotag preview went with it).
const REVIEW_LOG = "mavcraft://review-log";
let listening: Promise<string> | null = null;
/** The newest generation this window has heard of. */
let newest = 0;

function announce(generation: number | undefined) {
  if (!inTauri || generation === undefined) return;
  newest = Math.max(newest, generation);
  void (async () => {
    const from = await listenForOthers();
    const { emit } = await import("@tauri-apps/api/event");
    await emit(REVIEW_LOG, { from, generation });
  })().catch(() => {});
}

/** Another window opened or closed the log, making `generation` current: drop ours if it is older. */
export function otherWindowChanged(generation: number) {
  newest = Math.max(newest, generation);
  const st = useReview.getState();
  const mine = st.info?.generation;
  if (mine === undefined || mine >= generation) return;
  st.set({ info: null, track: null, report: null, plotted: [], ...NO_CURSOR });
}

/** Listen once for other windows' logs; resolves to this window's label. */
function listenForOthers(): Promise<string> {
  listening ??= (async () => {
    const [{ listen }, { getCurrentWindow }] = await Promise.all([import("@tauri-apps/api/event"), import("@tauri-apps/api/window")]);
    const me = getCurrentWindow().label;
    await listen<{ from: string; generation: number }>(REVIEW_LOG, (e) => {
      // emit reaches every window, this one included.
      if (e.payload.from === me || typeof e.payload.generation !== "number") return;
      otherWindowChanged(e.payload.generation);
    });
    return me;
  })();
  return listening;
}

/** Open a log (from a path, or a file dialog when none is given). */
export async function openLog(path?: string) {
  if (inTauri) void listenForOthers().catch(() => {});
  const st = useReview.getState();
  const p = path ?? (await guarded(api.pick(dirOf(useReviewPrefs.getState().recent[0]))));
  if (!p) return;
  st.set({ loading: p.split(/[\\/]/).pop() ?? p });
  const info = await guarded(api.open(p));
  if (!info) {
    st.set({ loading: null });
    return;
  }
  // Another window opened a log after this one: the core has that one now.
  if (info.generation !== undefined && info.generation < newest) {
    st.set({ loading: null });
    return;
  }
  announce(info.generation);
  const recent = [p, ...useReviewPrefs.getState().recent.filter((r) => r !== p)].slice(0, 8);
  useReviewPrefs.getState().set({ recent });
  const presets = availablePresets(info);
  const first = presets.includes("attitude") ? "attitude" : presets[0];
  const plotted = first ? withColors(presetFields(info, first)) : [];
  st.set({ info, loading: null, view: [0, Math.max(info.duration_s, 1)], yZoom: NO_Y, zoomBack: [], ...NO_CURSOR, plotted, track: null, report: null });
  const [track, report] = await Promise.all([guarded(api.track()), guarded(api.report())]);
  if (useReview.getState().info?.path === info.path) st.set({ track: track ?? null, report: report ?? null });
}

export async function closeLog() {
  announce(await guarded(api.close()));
  useReview.getState().set({ info: null, track: null, report: null, plotted: [], ...NO_CURSOR });
}

export function withColors(fields: Omit<Plotted, "color">[], existing: Plotted[] = []): Plotted[] {
  const out = [...existing];
  for (const f of fields) {
    if (out.some((p) => p.key === f.key && p.field === f.field)) continue;
    out.push({ ...f, color: nextColor(out.map((p) => p.color)) });
  }
  return out;
}

/** Add or remove a field on the graph. */
export function toggleField(key: string, field: string) {
  const st = useReview.getState();
  const has = st.plotted.some((p) => p.key === key && p.field === field);
  st.set({
    plotted: has ? st.plotted.filter((p) => !(p.key === key && p.field === field)) : withColors([{ key, field, axis: "left" }], st.plotted),
  });
}

/** Keep the cursor at `t` (an event, a click on the graph or the map). */
export function pinAt(t: number | null) {
  useReview.getState().set({ cursor: t, pin: t });
}

/** The pointer left the graph or the map: back to the kept moment. */
export function cursorHome() {
  const st = useReview.getState();
  if (st.cursor !== st.pin) st.set({ cursor: st.pin });
}

/** Place the next of the two measured moments: A, then B, then start over. */
export function placeMeasure(m: [number | null, number | null], t: number): [number | null, number | null] {
  return m[0] === null || m[1] !== null ? [t, null] : [Math.min(m[0], t), Math.max(m[0], t)];
}

/** Graph the fields a check points at, around the moment it found. */
export function showCheck(c: Check) {
  showGraph();
  const st = useReview.getState();
  const max = st.info?.duration_s ?? 1;
  const view: [number, number] = c.t !== undefined ? zoomView([0, max], c.t, Math.min(1, 60 / max), max) : [0, max];
  pushZoom();
  st.set({
    tab: "graph",
    plotted: withColors(c.fields.map(([key, field]) => ({ key, field, axis: "left" }))),
    view,
    yZoom: NO_Y,
    cursor: c.t ?? null,
    pin: c.t ?? null,
  });
}

function dirOf(p?: string): string | undefined {
  if (!p) return undefined;
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i > 0 ? p.slice(0, i) : undefined;
}

/** "2026-12-05 14:03:22" for a UTC time in µs, in local time. */
export function fmtUtc(us: number): string {
  const d = new Date(us / 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** EXIF camera time (µs, as if UTC) as it reads on the camera. */
export function fmtCamera(us: number): string {
  return new Date(us / 1000).toISOString().replace("T", " ").slice(0, 19);
}
