// PX4 support for the UI: the bundled parameter metadata and airframe list
// (loaded on first use, so ArduPilot users never pay for them), the
// calibration state machine driven by the vehicle's `[cal]` messages, and
// helpers for PX4's flight mode switch and rotor geometry.
import { create } from "zustand";
import { onCoreEvent, type Px4CalStep } from "./core";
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

interface MetaStore {
  params: Record<string, ParamMeta> | null;
  airframes: Airframe[] | null;
  version: string | null;
}

export const usePx4Meta = create<MetaStore>(() => ({ params: null, airframes: null, version: null }));

let loading: Promise<void> | null = null;

/** Load the bundled PX4 metadata once. Safe to call often. */
export function loadPx4Meta(): Promise<void> {
  if (!loading) {
    loading = Promise.all([import("./px4/params.json"), import("./px4/airframes.json")]).then(([p, a]) => {
      const params = (p.default ?? p) as unknown as { px4: string; params: Record<string, ParamMeta> };
      const frames = (a.default ?? a) as unknown as { airframes: Airframe[] };
      usePx4Meta.setState({ params: params.params, airframes: frames.airframes, version: params.px4 });
    });
  }
  return loading;
}

/** Firmware defaults from the bundled metadata, for the parameters the vehicle has. */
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

/** COM_FLTMODEn value for each mode name the core reports (mode.<name> keys). */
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
}

/** Whether a calibration of any kind is running on the vehicle. */
export const px4CalBusy = (s: Px4CalState) => s.status === "running" || s.status === "starting";

/** The PX4 calibration screen after another drone becomes active: a finished result is the last drone's. Pure. */
export function px4CalAfterSwitch(s: Px4CalState): Px4CalState {
  return px4CalBusy(s) || s === PX4_CAL_IDLE ? s : { ...PX4_CAL_IDLE };
}
