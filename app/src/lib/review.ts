// Log review: open an onboard log (.bin or .ulg), graph its fields with the
// map and timeline in step, the automatic report, KML/GPX export and photo
// geotagging. Graphs can be calculated from a formula and stacked on one time
// axis, parameter changes show where they happened, and a part of the log can
// be cut out. The parsing and analysis are in the core (mavcraft_core::review);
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
  /** Outputs that drive a motor, counted from 1, lift motors first. Empty when the log doesn't say which do. */
  motors: number[];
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

/** A parameter that got a new value while the log ran. Values that aren't numbers arrive as null. */
export interface ParamChange {
  t: number;
  name: string;
  from: number | null;
  to: number | null;
  /** A ground station asked for it (telemetry logs only). */
  asked?: boolean;
  /** A counter the autopilot keeps itself (run time, boot count), not a setting. */
  counter?: boolean;
}

/** What is wrong with a formula, and where (`at` counts characters from 0). */
export type FormulaError =
  | { code: "empty" | "too_long" | "no_field" }
  | { code: "unexpected"; at: number; found: string }
  | { code: "unclosed"; at: number }
  | { code: "unknown_function" | "unknown_field" | "unknown_param"; at: number; name: string }
  | { code: "args"; at: number; name: string; want: string };

/** A formula checked against the open log: what it reads, or why it can't be worked out. */
export type FormulaChecked = { ok: { fields: string[]; params: string[] } } | { err: FormulaError };

/** A part of a log saved as its own log. */
export interface CutReport {
  path: string;
  bytes: number;
  /** Messages of the part itself, and those brought along from before it. */
  kept: number;
  carried: number;
  anon: { moved: number } | null;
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
  paramChanges: () => invoke<ParamChange[]>("review_param_changes", { generation: gen() }),
  /** Check formulas against the open log, one answer each. */
  formula: (formulas: string[]) => invoke<FormulaChecked[]>("review_formula", { formulas, generation: gen() }),
  /** Save [t0, t1] of the open log as a smaller log; what was written, or null when cancelled. */
  cut: (name: string, t0: number, t1: number, hideLocation: boolean) =>
    invoke<CutReport | null>("review_cut", { name, t0, t1, hideLocation, generation: gen() }),
  exportPath: (format: "kml" | "gpx") => invoke<boolean>("review_export", { format, generation: gen() }),
  pickPhotos: () => invoke<string | null>("geotag_pick_dir"),
  scan: (dir: string) => invoke<Photo[]>("geotag_scan", { dir }),
  preview: (mode: GeotagMode) =>
    invoke<Preview>("geotag_preview", { mode: mode.kind === "time" ? { kind: "time", offset_s: mode.offsetS } : mode, generation: gen() }),
  write: (inPlace: boolean) => invoke<Written>("geotag_write", { inPlace }),
  thumb: (path: string) => invoke<string | null>("geotag_thumb", { path }),
};

/** The message "key" of a calculated graph: its field is the formula. */
export const CALC = "=";

/** A graphed field, or a calculated graph (`key` is CALC and `field` the formula). */
export interface Plotted {
  key: string;
  field: string;
  axis: "left" | "right";
  color: string;
  /** Which of the stacked graphs it is in, from the top (0 when left out). */
  pane?: number;
}

/** As many graphs as can be stacked on one time axis. */
export const MAX_PANES = 4;

/** What a graphed line is called: "ATT.Roll", or "= ATT.DesRoll - ATT.Roll". */
export function plotName(p: Pick<Plotted, "key" | "field">): string {
  return p.key === CALC ? `= ${p.field}` : `${p.key}.${p.field}`;
}

/** How a field is written in a formula. */
export function formulaRef(key: string, field: string): string {
  return `${key}.${field}`;
}

export type YRange = [number, number] | null;
/** The value ranges of one graph's two axes when zoomed by hand; null = fit the data. */
export interface YZoom {
  left: YRange;
  right: YRange;
}
/** One step of the graph's zoom history. */
export interface ZoomState {
  view: [number, number];
  /** By graph, from the top; a graph left out fits its data. */
  yZoom: YZoom[];
}
const NO_Y: YZoom[] = [];
const FIT: YZoom = { left: null, right: null };
const NO_CURSOR = { cursor: null, pin: null, measure: null };

/** The hand zoom of one of the stacked graphs. */
export function paneZoom(z: readonly YZoom[], pane: number): YZoom {
  return z[pane] ?? FIT;
}

/** `z` with one graph's axes changed. */
export function withPaneZoom(z: readonly YZoom[], pane: number, patch: Partial<YZoom>): YZoom[] {
  const out = Array.from({ length: Math.max(z.length, pane + 1) }, (_, i) => z[i] ?? FIT);
  out[pane] = { ...out[pane], ...patch };
  return out;
}

/** Whether any graph's values are zoomed by hand. */
export function anyYZoom(z: readonly YZoom[]): boolean {
  return z.some((p) => !!p && (p.left !== null || p.right !== null));
}

/** The stacked graphs in use, as `plotted` numbers them: 0, 1, 2 with none skipped. */
export function paneCount(plotted: readonly Pick<Plotted, "pane">[]): number {
  return plotted.reduce((n, p) => Math.max(n, (p.pane ?? 0) + 1), 1);
}

/**
 * Whether going from `prev` to `next` moved a line to another graph or took
 * the last graph away, so that the graphs' hand zooms no longer belong to them.
 */
export function panesMoved(prev: readonly Plotted[], next: readonly Plotted[]): boolean {
  if (paneCount(next) < paneCount(prev)) return true;
  const was = new Map(prev.map((p) => [`${p.key}\u0000${p.field}`, p.pane ?? 0]));
  return next.some((p) => {
    const pane = was.get(`${p.key}\u0000${p.field}`);
    return pane !== undefined && pane !== (p.pane ?? 0);
  });
}

/** Graph `next`, with the hand zooms of the stacked graphs dropped when the graphs were renumbered. */
export function setPlotted(next: Plotted[]) {
  const st = useReview.getState();
  st.set({ plotted: next, ...(panesMoved(st.plotted, next) ? { yZoom: [] } : {}) });
}

/** `plotted` with the graphs numbered from 0 without gaps, in the order they were. */
export function packPanes<T extends Pick<Plotted, "pane">>(plotted: readonly T[]): T[] {
  const used = [...new Set(plotted.map((p) => p.pane ?? 0))].sort((a, b) => a - b);
  if (used.every((p, i) => p === i)) return plotted as T[];
  return plotted.map((p) => ({ ...p, pane: used.indexOf(p.pane ?? 0) }));
}

/**
 * Move a line one graph down. From the last graph it opens a new one under
 * it; a line already alone in the last graph, or at the limit, goes back to
 * the top.
 */
export function movePane(plotted: readonly Plotted[], p: Plotted): Plotted[] {
  const n = paneCount(plotted);
  const at = p.pane ?? 0;
  const alone = !plotted.some((x) => x !== p && (x.pane ?? 0) === at);
  const to = at + 1 < n ? at + 1 : alone || n >= MAX_PANES ? 0 : n;
  return packPanes(plotted.map((x) => (x === p ? { ...x, pane: to } : x)));
}

/**
 * Stack what is graphed: one graph per message, or per unit when it is all
 * one message, or else per line, with a wanted value ("DesRoll") beside the
 * one it is for ("Roll"). Never more than MAX_PANES: the rest share the last.
 */
export function splitPanes(plotted: readonly Plotted[], unitOf: (p: Plotted) => string | undefined): Plotted[] {
  const groupBy = (f: (p: Plotted) => string) => {
    const ids: string[] = [];
    for (const p of plotted) if (!ids.includes(f(p))) ids.push(f(p));
    return { ids, f };
  };
  const pair = (p: Plotted) => (p.key === CALC ? `=${p.field}` : `${p.key}|${p.field.replace(/^(Des|Tar|D(?=[A-Z]))/, "").toLowerCase()}`);
  const tries = [groupBy((p) => p.key === CALC ? `=${p.field}` : p.key), groupBy((p) => unitOf(p) ?? ""), groupBy(pair)];
  const g = tries.find((x) => x.ids.length > 1) ?? tries[0];
  return plotted.map((p) => ({ ...p, pane: Math.min(g.ids.indexOf(g.f(p)), MAX_PANES - 1) }));
}

/** Everything in one graph again. */
export function joinPanes(plotted: readonly Plotted[]): Plotted[] {
  return plotted.map((p) => ({ ...p, pane: 0 }));
}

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
  /** Value ranges of each stacked graph's axes when zoomed by hand; a graph left out fits its data. */
  yZoom: YZoom[];
  /** Earlier zooms, newest last, for Back. */
  zoomBack: ZoomState[];
  plotted: Plotted[];
  track: Track | null;
  report: Report | null;
  /** Parameters that changed while the log ran, oldest first. */
  changes: ParamChange[];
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
  yZoom: NO_Y,
  zoomBack: [],
  plotted: [],
  track: null,
  report: null,
  changes: [],
  set: (p) => set(p),
}));

/** The formula being typed above the graph. */
interface FormulaBar {
  open: boolean;
  text: string;
  /** The graphed formula being changed, which the new text replaces. */
  editing: string | null;
  /** Where the next field goes in the text. */
  caret: number;
  /** Counts up when the text was changed from outside the box, so it takes the caret. */
  placed: number;
}
const BAR_CLOSED: FormulaBar = { open: false, text: "", editing: null, caret: 0, placed: 0 };
export const useFormulaBar = create<FormulaBar>(() => BAR_CLOSED);

/** Open the formula box, empty or with a graphed formula to change. */
export function openFormula(text = "", editing: string | null = null) {
  useFormulaBar.setState({ open: true, text, editing, caret: text.length, placed: useFormulaBar.getState().placed + 1 });
}

export function closeFormula() {
  useFormulaBar.setState(BAR_CLOSED);
}

/** Put `ref` in the formula where the caret is. False when no formula is being typed. */
export function insertInFormula(ref: string): boolean {
  const bar = useFormulaBar.getState();
  if (!bar.open) return false;
  const at = Math.min(bar.caret, bar.text.length);
  const before = bar.text.slice(0, at);
  // Two names side by side would read as one.
  const lead = /[\w\]).]$/.test(before) ? " " : "";
  const text = before + lead + ref + bar.text.slice(at);
  useFormulaBar.setState({ text, caret: at + lead.length + ref.length, placed: bar.placed + 1 });
  return true;
}

/** Remembered between runs: recently opened logs and the formulas kept for calculated graphs. */
export const useReviewPrefs = definePrefs("review", { recent: [] as string[], formulas: [] as string[] });

const MAX_FORMULAS = 40;

/** Keep a formula for other logs, or forget it. */
export function keepFormula(text: string, keep: boolean) {
  const f = text.trim();
  if (!f) return;
  const prefs = useReviewPrefs.getState();
  const rest = prefs.formulas.filter((x) => x !== f);
  prefs.set({ formulas: keep ? [f, ...rest].slice(0, MAX_FORMULAS) : rest });
}

/** Formulas that come with the app, by what they show; only those the open log can work out are offered. */
export const FORMULA_EXAMPLES: { id: string; formulas: string[] }[] = [
  { id: "rollError", formulas: ["ATT.DesRoll - ATT.Roll", "vehicle_attitude_setpoint.roll - vehicle_attitude.roll", "NAV_CONTROLLER_OUTPUT.nav_roll - deg(ATTITUDE.roll)"] },
  { id: "pitchError", formulas: ["ATT.DesPitch - ATT.Pitch", "vehicle_attitude_setpoint.pitch - vehicle_attitude.pitch", "NAV_CONTROLLER_OUTPUT.nav_pitch - deg(ATTITUDE.pitch)"] },
  { id: "power", formulas: ["BAT.Volt * BAT.Curr", "battery_status.voltage_v * battery_status.current_a", "SYS_STATUS.voltage_battery/1000 * SYS_STATUS.current_battery/100"] },
  { id: "climb", formulas: ["rate(lowpass(BARO.Alt, 1))", "rate(lowpass(vehicle_air_data.baro_alt_meter, 1))", "rate(lowpass(VFR_HUD.alt, 1))"] },
  { id: "vibration", formulas: ["hypot(VIBE.VibeX, VIBE.VibeY, VIBE.VibeZ)", "hypot(VIBRATION.vibration_x, VIBRATION.vibration_y, VIBRATION.vibration_z)"] },
];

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

/** What the presets need to know of a log. */
type PresetLog = Pick<LogInfo, "messages"> & Partial<Pick<LogInfo, "motors">>;

/** The Motors preset with the outputs the motors are on: a VTOL plane has its control surfaces on the first four. */
function motorRows(outputs: number[]): (typeof PRESETS)[number]["fields"] {
  return [
    [["RCOU"], outputs.map((n) => `C${n}`), "left"],
    // ArduPilot logs outputs 15 and up in a message of their own.
    [["RCO2"], outputs.map((n) => `C${n}`), "left"],
    [["actuator_motors"], outputs.map((n) => `control[${n - 1}]`), "left"],
    [["SERVO_OUTPUT_RAW"], outputs.map((n) => `servo${n}_raw`), "left"],
  ];
}

/** The fields a preset graphs in this log (first instance of each message). */
export function presetFields(info: PresetLog, id: string): Omit<Plotted, "color">[] {
  if (id === "motors" && info.motors?.length) {
    const known = fieldsIn(info, motorRows(info.motors));
    if (known.length) return known;
  }
  const p = PRESETS.find((x) => x.id === id);
  return p ? fieldsIn(info, p.fields) : [];
}

function fieldsIn(info: PresetLog, rows: (typeof PRESETS)[number]["fields"]): Omit<Plotted, "color">[] {
  const out: Omit<Plotted, "color">[] = [];
  for (const [names, fields, axis] of rows) {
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
export function availablePresets(info: PresetLog): string[] {
  return PRESETS.filter((p) => presetFields(info, p.id).length > 0).map((p) => p.id);
}

/** "1:05:03" or "4:07.5" (log time). */
export function fmtLogTime(s: number, precise = false): string {
  const neg = s < 0;
  // Rounded before it is split into minutes and seconds: 59.96 is "1:00.0", never "0:60.0".
  s = precise ? Math.round(Math.abs(s) * 10) / 10 : Math.abs(s);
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
  if (a.view[0] !== b.view[0] || a.view[1] !== b.view[1]) return false;
  for (let i = 0; i < Math.max(a.yZoom.length, b.yZoom.length); i++) {
    const [x, y] = [paneZoom(a.yZoom, i), paneZoom(b.yZoom, i)];
    if (!r(x.left, y.left) || !r(x.right, y.right)) return false;
  }
  return true;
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

/** The ERR subsystems whose code is a number of its own, from 0: the mode that was refused, the EKF core switched to. */
const FLIGHT_MODE = 10;
const EKF_PRIMARY = 24;

/** Whether an ArduPilot ERR says that a fault is over: code 0 of the other subsystems. */
export const errCleared = (e: { subsys: number; code: number }) => e.code === 0 && e.subsys !== FLIGHT_MODE && e.subsys !== EKF_PRIMARY;

/** Severity of an event for the timeline: 0 info, 1 warning, 2 error. */
export function eventSeverity(e: LogEvent): 0 | 1 | 2 {
  switch (e.kind) {
    case "error":
      return errCleared(e) ? 0 : 2;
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
      if (e.subsys === EKF_PRIMARY) return t("review.ev.ekfCore", { n: e.code });
      const sub = i18n.exists(`review.subsys.${e.subsys}`) ? t(`review.subsys.${e.subsys}`) : t("review.subsys.other", { n: e.subsys });
      return errCleared(e) ? t("review.ev.errorCleared", { sub }) : t("review.ev.error", { sub, code: e.code });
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
  const { info } = useReview.getState();
  try {
    return await p;
  } catch (e) {
    const now = useReview.getState();
    // Asked about a log that another one picked in this window took the place of, or is about to.
    if (isCoreError(e) && e.code === "review_stale" && info && (now.info !== info || now.loading)) return undefined;
    // Another window opened a log in its place: show the list, not that log under this one's name.
    if (isCoreError(e) && e.code === "review_stale") useReview.getState().set({ info: null, track: null, report: null, changes: [], plotted: [], ...NO_CURSOR });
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
  st.set({ info: null, track: null, report: null, changes: [], plotted: [], ...NO_CURSOR });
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

/** The core read this log after one picked later had opened: there is nothing to show and nothing wrong. */
const superseded = (e: unknown): undefined => {
  if (isCoreError(e) && e.code === "review_superseded") return undefined;
  throw e;
};

/** Logs picked in this window so far. */
let picks = 0;

/** Open a log (from a path, or a file dialog when none is given). */
export async function openLog(path?: string) {
  if (inTauri) void listenForOthers().catch(() => {});
  const st = useReview.getState();
  const p = path ?? (await guarded(api.pick(dirOf(useReviewPrefs.getState().recent[0]))));
  if (!p) return;
  const pick = ++picks;
  st.set({ loading: p.split(/[\\/]/).pop() ?? p });
  const info = await guarded(api.open(p).catch(superseded));
  // Another log picked while this one was read is still loading.
  const loaded = pick === picks ? { loading: null } : {};
  if (!info) {
    st.set(loaded);
    return;
  }
  // Another window opened a log after this one: the core has that one now.
  if (info.generation !== undefined && info.generation < newest) {
    st.set(loaded);
    return;
  }
  announce(info.generation);
  closeFormula();
  const recent = [p, ...useReviewPrefs.getState().recent.filter((r) => r !== p)].slice(0, 8);
  useReviewPrefs.getState().set({ recent });
  const presets = availablePresets(info);
  const first = presets.includes("attitude") ? "attitude" : presets[0];
  const plotted = first ? withColors(presetFields(info, first)) : [];
  st.set({ info, ...loaded, view: [0, Math.max(info.duration_s, 1)], yZoom: NO_Y, zoomBack: [], ...NO_CURSOR, plotted, track: null, report: null, changes: [] });
  // A log without them is no error: the graph just has no parameter marks.
  const changes = api.paramChanges().catch(() => [] as ParamChange[]);
  const [track, report] = await Promise.all([guarded(api.track()), guarded(api.report())]);
  if (useReview.getState().info === info) st.set({ track: track ?? null, report: report ?? null, changes: await changes });
}

export async function closeLog() {
  announce(await guarded(api.close()));
  closeFormula();
  useReview.getState().set({ info: null, track: null, report: null, changes: [], plotted: [], ...NO_CURSOR });
}

export function withColors(fields: Omit<Plotted, "color">[], existing: Plotted[] = []): Plotted[] {
  const out = [...existing];
  for (const f of fields) {
    if (out.some((p) => p.key === f.key && p.field === f.field)) continue;
    out.push({ ...f, color: nextColor(out.map((p) => p.color)) });
  }
  return out;
}

/** Add or remove a field on the graph. A new one joins the graph the last line went to. */
export function toggleField(key: string, field: string) {
  const st = useReview.getState();
  const has = st.plotted.some((p) => p.key === key && p.field === field);
  const pane = st.plotted[st.plotted.length - 1]?.pane ?? 0;
  setPlotted(has ? packPanes(st.plotted.filter((p) => !(p.key === key && p.field === field))) : withColors([{ key, field, axis: "left", pane }], st.plotted));
}

/**
 * Graph a formula, in place of `instead` (the formula being edited) when
 * given. `own`: in a graph of its own under the others when there is room,
 * as its values seldom share a scale with what is graphed.
 */
export function plotFormula(text: string, instead?: string | null, own = false) {
  const f = text.trim();
  if (!f) return;
  const st = useReview.getState();
  const old = instead ? st.plotted.find((p) => p.key === CALC && p.field === instead) : undefined;
  if (old) {
    // The same line, where it was; a formula already graphed isn't graphed twice.
    const twice = st.plotted.some((p) => p !== old && p.key === CALC && p.field === f);
    setPlotted(twice ? packPanes(st.plotted.filter((p) => p !== old)) : st.plotted.map((p) => (p === old ? { ...p, field: f } : p)));
    return;
  }
  const n = paneCount(st.plotted);
  const pane = !st.plotted.length ? 0 : own && n < MAX_PANES ? n : (st.plotted[st.plotted.length - 1].pane ?? 0);
  st.set({ plotted: withColors([{ key: CALC, field: f, axis: "left", pane }], st.plotted) });
}

/** Go to a moment in the graph: the cursor kept there, with `around` seconds in view. */
export function showMoment(t: number, around = 60) {
  showGraph();
  const st = useReview.getState();
  const max = Math.max(st.info?.duration_s ?? 1, 1);
  pushZoom();
  const inView = t >= st.view[0] && t <= st.view[1] && st.view[1] - st.view[0] <= around * 2;
  st.set({ tab: "graph", cursor: t, pin: t, ...(inView ? {} : { view: zoomView([0, max], t, Math.min(1, around / max), max) }) });
}

/** "1.5", "0.135", "1e-7": a parameter's value as short as it reads exactly; "–" when it is no number. */
export function fmtParam(v: number | null | undefined): string {
  if (v === null || v === undefined || !isFinite(v)) return "–";
  return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(7)));
}

/** "ATC_RAT_RLL_P 0.135 → 0.15". */
export function changeText(c: ParamChange): string {
  return `${c.name} ${fmtParam(c.from)} → ${fmtParam(c.to)}`;
}

/** "1:05:03.5", "4:07" or "247.5" as seconds; null when it isn't a time. */
export function parseLogTime(text: string): number | null {
  const s = text.trim().replace(",", ".");
  if (!/^\d+(:\d{1,2}){0,2}(\.\d*)?$/.test(s)) return null;
  const parts = s.split(":").map(Number);
  if (parts.slice(1).some((p) => p >= 60)) return null;
  const v = parts.reduce((acc, p) => acc * 60 + p, 0);
  return isFinite(v) ? v : null;
}

/** "flight_cut_2m10s-8m40s.bin" (+ "_anon" before the ending when the location is hidden). */
export function cutName(log: string, [a, b]: [number, number], anon: boolean): string {
  const dot = log.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [log.slice(0, dot), log.slice(dot + 1)] : [log || "flight", "bin"];
  const f = (s: number) => {
    const n = Math.max(0, Math.round(s));
    const h = Math.floor(n / 3600);
    return `${h ? `${h}h` : ""}${String(Math.floor((n % 3600) / 60)).padStart(h ? 2 : 1, "0")}m${String(n % 60).padStart(2, "0")}s`;
  };
  return `${stem}_cut_${f(a)}-${f(b)}${anon ? "_anon" : ""}.${ext}`;
}

/** Plain words for a formula that can't be worked out. */
export function formulaErrorText(e: FormulaError): string {
  const vars: Record<string, string | number> = { at: "at" in e ? e.at + 1 : 0 };
  if ("name" in e) vars.name = e.name;
  if ("found" in e) vars.found = e.found;
  if ("want" in e) vars.want = e.want;
  // Nothing where something was expected: the formula stops short.
  const key = `review.formula.err.${e.code === "unexpected" && !e.found ? "ended" : e.code}`;
  return i18n.exists(key) ? i18n.t(key, vars) : e.code;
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
    plotted: withColors(c.fields.map(([key, field]) => ({ key, field, axis: "left" as const }))),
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
