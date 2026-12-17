// PX4 support for the UI: parameter metadata (the vehicle's own, read over
// MAVFTP, else the bundled copy) and the airframe list (loaded on first use,
// so ArduPilot users never pay for them), the
// calibration state machine driven by the vehicle's `[cal]` messages, and
// helpers for PX4's flight mode switch and rotor geometry.
import { create } from "zustand";
import i18n from "../i18n";
import { core, inTauri, onCoreEvent, type Px4CalStep } from "./core";
import type { MotorPos } from "./calibration";

// ---------------------------------------------------------------- metadata

/** One parameter's metadata, as written by scripts/px4-metadata.py. */
export interface ParamMeta {
  /** Group, e.g. "Commander". */
  g: string;
  /** i int32, f float, b boolean, e enum, m bitmask */
  t: "i" | "f" | "b" | "e" | "m";
  /** Short description. */
  s?: string;
  /** Long description. */
  l?: string;
  d?: number;
  min?: number;
  max?: number;
  inc?: number;
  dec?: number;
  /** Unit. */
  u?: string;
  /** Reboot required. */
  r?: 1;
  /** Developer / advanced. */
  adv?: 1;
  /** Enum values. */
  v?: Record<string, string>;
  /** Bitmask bits. */
  b?: Record<string, string>;
}

export interface Airframe {
  id: number;
  name: string;
  type: string;
  class: string;
  /** [x forward, y right, ccw] per rotor, in PX4 rotor order. */
  rotors?: [number, number, number][];
}

/** Where the parameter metadata comes from: the vehicle's own file or the copy bundled with the app. */
export type Px4MetaSource = "vehicle" | "bundled";

interface MetaStore {
  params: Record<string, ParamMeta> | null;
  airframes: Airframe[] | null;
  /** The PX4 release `params` describes: the vehicle's own ("v1.16.0") or the bundled one ("v1.18.0"). */
  version: string | null;
  source: Px4MetaSource | null;
  /** The vehicle (sysid) whose own metadata `params` is; null when bundled. */
  sysid: number | null;
}

export const usePx4Meta = create<MetaStore>(() => ({ params: null, airframes: null, version: null, source: null, sysid: null }));

interface Bundled {
  params: Record<string, ParamMeta>;
  airframes: Airframe[];
  version: string;
}

let bundled: Bundled | null = null;
let bundledLoad: Promise<Bundled> | null = null;

/** The metadata bundled with the app (generated from one PX4 release by scripts/px4-metadata.py). */
function loadBundled(): Promise<Bundled> {
  if (!bundledLoad) {
    bundledLoad = Promise.all([import("./px4/params.json"), import("./px4/airframes.json")]).then(([p, a]) => {
      const params = (p.default ?? p) as unknown as { px4: string; params: Record<string, ParamMeta> };
      const frames = (a.default ?? a) as unknown as { airframes: Airframe[] };
      bundled = { params: params.params, airframes: frames.airframes, version: params.px4 };
      return bundled;
    });
  }
  return bundledLoad;
}

function showBundled(b: Bundled) {
  usePx4Meta.setState({ params: b.params, airframes: b.airframes, version: b.version, source: "bundled", sysid: null });
}

/** What `metaOwner` looks at in the app store. */
export interface MetaOwnerInput {
  connected: boolean;
  vehicleLost?: boolean;
  /** Set while the link is being re-opened: the vehicle must be read again after. */
  reconnecting?: unknown;
  t: { sysid: number; firmware: string | null; flavor?: string } | null;
}

/**
 * The vehicle whose own parameter metadata to read: a connected PX4 vehicle's
 * sysid, else null. ACFLY says PX4 in its HEARTBEAT but has its own
 * parameters; ArduPilot and MSP boards serve no PX4 metadata.
 */
export function metaOwner(s: MetaOwnerInput): number | null {
  const t = s.t;
  if (!s.connected || s.vehicleLost || s.reconnecting || !t || !t.sysid) return null;
  return t.firmware === "px4" && t.flavor !== "acfly" ? t.sysid : null;
}

/** The vehicle's metadata over the bundled, parameter by parameter: one the
 *  vehicle's file lacks keeps its bundled entry, one it has is all its own. */
export function mergeMeta(base: Record<string, ParamMeta>, vehicle: Record<string, ParamMeta>): Record<string, ParamMeta> {
  return { ...base, ...vehicle };
}

/** The vehicle whose metadata is loaded, loading, or failed to load (not asked again). */
let vehicleFor: number | null = null;
let inflight: Promise<void> | null = null;
/** Bumped whenever the owner changes: a request from an older generation never
 *  publishes, even if it was for the same sysid (A → B → A, or a reconnect). */
let generation = 0;
/** A page used PX4 metadata: follow vehicle changes from then on. */
let wanted = false;
let watching = false;

/** Load the PX4 metadata: the bundled copy at once, then the vehicle's own
 *  (read once per vehicle and link), which replaces it while that vehicle is
 *  shown. Without one (fetch failed, not PX4) the bundled copy stays. Safe to
 *  call often. */
export async function loadPx4Meta(): Promise<void> {
  const b = await loadBundled();
  if (usePx4Meta.getState().params === null) showBundled(b);
  wanted = true;
  await loadVehicleMeta();
}

async function loadVehicleMeta(): Promise<void> {
  if (!inTauri) return;
  // Imported here: the store pulls in much of the app.
  const { useApp } = await import("./store");
  if (!watching) {
    watching = true;
    useApp.subscribe((s) => {
      const owner = metaOwner(s);
      if (owner === vehicleFor) return;
      // Another vehicle, a new link or the vehicle back after a reboot (maybe
      // with new firmware): never label it with the previous one's table.
      vehicleFor = null;
      inflight = null;
      generation++;
      if (usePx4Meta.getState().source === "vehicle" && bundled) showBundled(bundled);
      if (owner !== null && wanted) void loadVehicleMeta();
    });
  }
  const owner = metaOwner(useApp.getState());
  if (owner === null) return;
  if (owner === vehicleFor) return inflight ?? undefined;
  vehicleFor = owner;
  const gen = generation;
  const run = (async () => {
    try {
      const m = await core.vehicleParamMeta(owner);
      const params = JSON.parse(m.params) as Record<string, ParamMeta>;
      const b = await loadBundled();
      if (gen !== generation || vehicleFor !== owner) return;
      usePx4Meta.setState({
        params: mergeMeta(b.params, params),
        airframes: b.airframes,
        version: m.version ? `v${m.version}` : null,
        source: "vehicle",
        sysid: owner,
      });
    } catch {
      // No metadata from this vehicle (older PX4, ACFLY before it is told
      // apart, a replay): the bundled copy stays.
    }
  })();
  inflight = run;
  await run;
  if (inflight === run) inflight = null;
}

/** Forget what was loaded (tests). */
export function resetPx4Meta() {
  vehicleFor = null;
  generation++;
  inflight = null;
  wanted = false;
  usePx4Meta.setState({ params: null, airframes: null, version: null, source: null, sysid: null });
}

/** Firmware defaults from the PX4 metadata (the vehicle's own when loaded), for the parameters the vehicle has. */
export async function px4Defaults(have: Record<string, unknown>): Promise<Record<string, number>> {
  await loadPx4Meta();
  const meta = usePx4Meta.getState().params ?? {};
  const out: Record<string, number> = {};
  for (const name of Object.keys(have)) {
    const d = meta[name]?.d;
    if (d !== undefined) out[name] = d;
  }
  return out;
}

/** Units in PX4 metadata that read better spelled differently. */
export function unitLabel(u?: string): string {
  if (!u) return "";
  const map: Record<string, string> = { us: "µs", deg: "°", norm: "", "%/100": "", celcius: "°C", "deg/s": "°/s" };
  return map[u] ?? u;
}

/** Why a value can't be written, or null when it's fine. `ptype` (MAV_PARAM_TYPE)
 *  decides whole numbers when known, else the metadata's type does. */
export function checkValue(meta: ParamMeta | undefined, v: number, ptype?: number): "range" | "integer" | null {
  if (!meta) return null;
  if (!Number.isFinite(v)) return "range";
  const whole = ptype !== undefined ? ptype !== 9 && ptype !== 10 : meta.t !== undefined && meta.t !== "f";
  if (whole && !Number.isInteger(v)) return "integer";
  if (meta.min !== undefined && v < meta.min) return "range";
  if (meta.max !== undefined && v > meta.max) return "range";
  return null;
}

/** Enum options in the vehicle's order. Bitmask and boolean get their own controls. */
export function enumOptions(meta: ParamMeta | undefined): { v: number; label: string }[] | null {
  if (meta?.t === "b") return [];
  if (!meta?.v) return null;
  return Object.entries(meta.v).map(([k, label]) => ({ v: Number(k), label }));
}

/** Names of the bits set in a bitmask value. */
export function bitsSet(meta: ParamMeta | undefined, v: number): string[] {
  if (!meta?.b) return [];
  return Object.entries(meta.b)
    .filter(([bit]) => (v & (1 << Number(bit))) !== 0)
    .map(([, label]) => label);
}

/** Airframes grouped by class (Copter, Plane, VTOL...), in a stable order. */
/** The airframe list's class for a vehicle (HEARTBEAT class, VTOL flag), or null. */
export function airframeClassOf(cls: string, vtol: string | undefined): string | null {
  if (vtol === "yes") return "VTOL";
  return ({ copter: "Copter", plane: "Plane", rover: "Rover", boat: "Rover", sub: "Underwater Robot" } as Record<string, string>)[cls] ?? null;
}

export function airframeGroups(list: Airframe[]): [string, Airframe[]][] {
  const order = ["Copter", "Plane", "VTOL", "Rover", "Underwater Robot", "Airship", "Autogyro", "Balloon", "Spacecraft"];
  const m = new Map<string, Airframe[]>();
  for (const a of list) m.set(a.class, [...(m.get(a.class) ?? []), a]);
  for (const v of m.values()) v.sort((a, b) => a.id - b.id);
  return [...m.entries()].sort((a, b) => {
    const ia = order.indexOf(a[0]);
    const ib = order.indexOf(b[0]);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a[0].localeCompare(b[0]);
  });
}

// ---------------------------------------------------------------- geometry

/** Motor positions from PX4's control allocation parameters (CA_ROTORn_PX/PY/KM).
 *  PX4 motor n is output function Motor n; a negative moment coefficient spins CW. */
export function rotorLayout(params: Record<string, { value: number }>): MotorPos[] | null {
  const n = params.CA_ROTOR_COUNT?.value ?? 0;
  if (!n || n > 12) return null;
  // A fixed-wing's motors push or pull along the fuselage: no lift rotors to draw.
  if (params.CA_AIRFRAME?.value === 1) return null;
  const out: MotorPos[] = [];
  for (let i = 0; i < n; i++) {
    // Only lift rotors (thrust axis down, CA_ROTORn_AZ about -1) belong on the
    // top view: a VTOL's pusher (AX 1, AZ 0) would be drawn as a fifth lift rotor.
    // PX4 allows non-unit axis vectors (only the direction matters): normalise first.
    const az = params[`CA_ROTOR${i}_AZ`]?.value;
    if (az !== undefined) {
      const ax = params[`CA_ROTOR${i}_AX`]?.value ?? 0;
      const ay = params[`CA_ROTOR${i}_AY`]?.value ?? 0;
      const len = Math.hypot(ax, ay, az);
      if (len > 0 && Math.abs(az) / len < 0.5) continue;
    }
    const x = params[`CA_ROTOR${i}_PX`]?.value ?? 0;
    const y = params[`CA_ROTOR${i}_PY`]?.value ?? 0;
    if (x === 0 && y === 0 && n > 1) return null; // geometry not set
    const km = params[`CA_ROTOR${i}_KM`]?.value ?? 0.05;
    out.push({ out: i + 1, angle: (Math.atan2(y, x) * 180) / Math.PI, cw: km < 0, test: i + 1 });
  }
  return out.length ? out : null;
}

/** Same, from an airframe's default geometry (to preview before switching). */
export function airframeLayout(a: Airframe | undefined): MotorPos[] | null {
  if (!a?.rotors || a.rotors.length < 2) return null;
  return a.rotors.map(([x, y, ccw], i) => ({ out: i + 1, angle: (Math.atan2(y, x) * 180) / Math.PI, cw: !ccw, test: i + 1 }));
}

// ---------------------------------------------------------------- flight modes

/** The flight mode slot (1..6) PX4 selects: the channel's calibrated range
 *  split into six equal bands. */
export function px4ModeSlot(pwm: number, min = 1000, max = 2000, reversed = false): number {
  if (max <= min) return 1;
  let f = (pwm - min) / (max - min);
  if (reversed) f = 1 - f;
  return Math.min(6, Math.max(1, Math.floor(f * 6) + 1));
}

/** COM_FLTMODEn value for each mode name the core reports (mode.<name> keys),
 *  in the order the mode switch page lists them. PX4 only adds values, so a
 *  value keeps its mode across releases; which values a vehicle has comes
 *  from its metadata (`px4SlotModes`). */
export const PX4_SLOT_MODES: { v: number; mode: string }[] = [
  { v: -1, mode: "" },
  { v: 0, mode: "MANUAL" },
  { v: 8, mode: "STABILIZED" },
  { v: 6, mode: "ACRO" },
  { v: 1, mode: "ALTCTL" },
  { v: 16, mode: "ALTITUDE_CRUISE" },
  { v: 2, mode: "POSCTL" },
  { v: 9, mode: "POSCTL_SLOW" },
  { v: 4, mode: "HOLD" },
  { v: 3, mode: "MISSION" },
  { v: 10, mode: "TAKEOFF" },
  { v: 11, mode: "LAND" },
  { v: 5, mode: "RTL" },
  { v: 12, mode: "FOLLOW_TARGET" },
  { v: 13, mode: "PRECLAND" },
  { v: 7, mode: "OFFBOARD" },
];

/**
 * The modes a mode slot can take on this vehicle: the values its COM_FLTMODEn
 * metadata lists (`values`), each with its mode name (for a translated label)
 * when known, else the metadata's own label (external modes and modes newer
 * than this table). Without metadata, the whole table.
 */
export function px4SlotModes(values?: Record<string, string>): { v: number; mode: string; label?: string }[] {
  if (!values || Object.keys(values).length === 0) return PX4_SLOT_MODES;
  const known = PX4_SLOT_MODES.filter((m) => values[String(m.v)] !== undefined);
  const extra = Object.entries(values)
    .map(([k, label]) => ({ v: Number(k), mode: "", label }))
    .filter((m) => Number.isFinite(m.v) && !PX4_SLOT_MODES.some((k) => k.v === m.v))
    .sort((a, b) => a.v - b.v);
  return [...known, ...extra];
}

/** RC channel choices for a PX4 RC_MAP_* parameter: the channels its metadata
 *  lists (0 = unassigned), else 0..18. */
export function px4ChannelValues(meta: ParamMeta | undefined): number[] {
  const listed = meta?.v ? Object.keys(meta.v).map(Number).filter((n) => Number.isInteger(n) && n >= 0) : [];
  return listed.length ? listed.sort((a, b) => a - b) : Array.from({ length: 19 }, (_, i) => i);
}

// ---------------------------------------------------------------- calibration

/** PX4's six sides, in the order the UI shows them. */
export const PX4_SIDES = ["down", "up", "left", "right", "front", "back"] as const;
export type Px4Side = (typeof PX4_SIDES)[number];

/** The accel pose shown for each PX4 side (see `Pose3D`). */
export const SIDE_POSE = {
  down: "level",
  up: "back",
  left: "left",
  right: "right",
  front: "noseDown",
  back: "noseUp",
} as const;

export type Px4CalStatus = "idle" | "starting" | "running" | "done" | "failed" | "cancelled";

export interface Px4CalState {
  status: Px4CalStatus;
  /** accel, mag, gyro, level, esc, airspeed, baro */
  sensor: string;
  /** Sides still to do (from the vehicle's "pending" lists). */
  pending: Px4Side[];
  done: Px4Side[];
  /** The side being measured now. */
  current: Px4Side | null;
  /** Rotation progress on the current side (compass), 0..100. */
  sidePct: number;
  /** Overall progress, 0..100. */
  pct: number;
  /** Motion detected: ask the user to hold still. */
  holdStill: boolean;
  /** ESC calibration: waiting for the battery. */
  battery: "none" | "connect" | "connected";
  /** The last instruction or failure reason from the vehicle. */
  note: string;
}

export const PX4_CAL_IDLE: Px4CalState = {
  status: "idle",
  sensor: "",
  pending: [],
  done: [],
  current: null,
  sidePct: 0,
  pct: 0,
  holdStill: false,
  battery: "none",
  note: "",
};

const isSide = (s: string): s is Px4Side => (PX4_SIDES as readonly string[]).includes(s);

/** Advance the calibration state with one step from the vehicle. Pure. */
export function px4CalReduce(s: Px4CalState, e: Px4CalStep): Px4CalState {
  switch (e.kind) {
    case "started":
      return { ...PX4_CAL_IDLE, status: "running", sensor: e.sensor };
    case "pending": {
      const pending = e.sides.filter(isSide);
      return { ...s, pending, done: PX4_SIDES.filter((x) => !pending.includes(x)), holdStill: false };
    }
    case "detected":
      return isSide(e.side) ? { ...s, current: e.side, sidePct: 0, holdStill: false } : s;
    case "sideProgress":
      return isSide(e.side) ? { ...s, current: e.side, sidePct: e.pct } : s;
    case "sideDone":
    case "sideAlready": {
      if (!isSide(e.side)) return s;
      const done = s.done.includes(e.side) ? s.done : [...s.done, e.side];
      return { ...s, done, pending: s.pending.filter((x) => x !== e.side), current: null, sidePct: 0 };
    }
    case "progress":
      return { ...s, pct: e.pct };
    case "holdStill":
      return { ...s, holdStill: true };
    case "connectBattery":
      return { ...s, battery: "connect" };
    case "batteryConnected":
      return { ...s, battery: "connected" };
    case "done":
      return { ...s, status: "done", pct: 100, current: null, holdStill: false, pending: [], done: s.done.length ? [...PX4_SIDES] : [] };
    case "failed":
      return { ...s, status: "failed", note: e.reason, current: null };
    case "cancelled":
      return { ...s, status: "cancelled", current: null };
    case "info":
      return { ...s, note: e.text };
  }
}

export const usePx4Cal = create<{ cal: Px4CalState; set: (c: Px4CalState) => void }>((set) => ({
  cal: PX4_CAL_IDLE,
  set: (cal) => set({ cal }),
}));

let bridged = false;

/** Route PX4 calibration events into `usePx4Cal`. Safe to call more than once. */
export function startPx4CalBridge() {
  if (bridged) return;
  bridged = true;
  void onCoreEvent((e) => {
    const st = usePx4Cal.getState();
    if (e.type === "px4Cal") {
      lastStepAt = Date.now();
      const { type: _t, ...step } = e;
      st.set(px4CalReduce(st.cal, step as Px4CalStep));
    } else if (e.type === "activeVehicle") {
      // Another drone: the last drone's result isn't this one's (a running one holds its drone).
      const next = px4CalAfterSwitch(st.cal);
      if (next !== st.cal) st.set(next);
    } else if (e.type === "linkClosed" || e.type === "vehicleLost") {
      if (st.cal.status === "running" || st.cal.status === "starting") st.set({ ...st.cal, status: "failed", note: "" });
    }
  });
  setInterval(() => void checkPx4CalStalled(), 2000);
}

/** How long the vehicle has to say "[cal] calibration started" once it accepted the command. */
export const PX4_CAL_START_MS = 5000;
let attempts = 0;

/** A new calibration attempt, taken before its command is sent: watches of
 *  older attempts stop counting from here, even while this command waits for
 *  its answer. */
export function newPx4CalAttempt(): number {
  return ++attempts;
}

/**
 * After attempt `attempt`'s command was accepted: if the vehicle hasn't said it
 * started within `ms`, put the screen back to idle and call `onNoStart`.
 * Covers every kind (sides, quick ones, ESC, airspeed), whichever page is open.
 * Does nothing once a newer attempt has begun.
 */
export function watchPx4CalStart(attempt: number, onNoStart: () => void, ms = PX4_CAL_START_MS) {
  setTimeout(() => {
    if (attempt !== attempts) return;
    const st = usePx4Cal.getState();
    if (st.cal.status !== "starting") return;
    st.set({ ...PX4_CAL_IDLE });
    onNoStart();
  }, ms);
}

/** Calibrations that run by themselves for a few seconds and report as they
 *  go. The others wait for the operator (sides, ESC battery, blowing into the
 *  pitot) and may rightly stay quiet for long. */
const SELF_RUNNING = ["gyro", "level", "baro", "accel_quick"];
/** No word from a self-running calibration for this long: the vehicle is stuck. */
export const PX4_CAL_STALL_MS = 30_000;
let lastStepAt = 0;

/** Whether `s` is a self-running calibration the vehicle has said nothing
 *  about for `PX4_CAL_STALL_MS` (PX4's commander can hang in one, e.g. baro on
 *  SIH, and then refuses Cancel as busy). Pure. */
export function px4CalStalled(s: Px4CalState, lastStep: number, now: number): boolean {
  return s.status === "running" && SELF_RUNNING.includes(s.sensor) && now - lastStep >= PX4_CAL_STALL_MS;
}

/** Give up on a stalled calibration: the screen says so and the drone is let
 *  go (a restart of the vehicle ends the hang). Checked every few seconds. */
export function checkPx4CalStalled(now = Date.now()): boolean {
  const st = usePx4Cal.getState();
  if (!px4CalStalled(st.cal, lastStepAt, now)) return false;
  st.set({ ...st.cal, status: "failed", current: null, note: i18n.t("setup.px4.cal.stalled") });
  return true;
}

/** Note when a calibration step came (tests; the bridge does it for core events). */
export function notePx4CalStep(at = Date.now()) {
  lastStepAt = at;
}

/** Whether a calibration of any kind is running on the vehicle. */
export const px4CalBusy = (s: Px4CalState) => s.status === "running" || s.status === "starting";

/** The PX4 calibration screen after another drone becomes active: a finished result is the last drone's. Pure. */
export function px4CalAfterSwitch(s: Px4CalState): Px4CalState {
  return px4CalBusy(s) || s === PX4_CAL_IDLE ? s : { ...PX4_CAL_IDLE };
}
