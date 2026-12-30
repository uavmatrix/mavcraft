// State and pure helpers for vehicle setup and calibration. Calibration events
// from the core land in `useCal`, so a running calibration survives switching
// pages in Setup.
import { create } from "zustand";
import { useApp } from "./store";
import { core, isCoreError, onCoreEvent, type CompassMotStatus, type MagProgress, type MagReport, type RcChannelCal } from "./core";
import { compassMotOutcome, type CompassMotResult } from "./hardware";

/** The 6 accelerometer positions in the order ArduPilot asks for them. */
export const ACCEL_POSES = ["level", "left", "right", "noseDown", "noseUp", "back"] as const;
export type AccelPose = (typeof ACCEL_POSES)[number];
export const ACCEL_SUCCESS = 16777215;
export const ACCEL_FAILED = 16777216;

/** CSS 3D body rotation for each pose (applied before the camera tilt).
 *  Body axes as CSS has them: x right, y toward the tail (the nose is at -y),
 *  z up out of the ground. rotateX(+90°) sends the nose into the ground. */
export const POSE_TRANSFORM: Record<AccelPose, string> = {
  level: "rotateY(0deg)",
  left: "rotateY(-90deg)",
  right: "rotateY(90deg)",
  noseDown: "rotateX(90deg)",
  noseUp: "rotateX(-90deg)",
  back: "rotateY(180deg)",
};

/** Whether the vehicle stands on an edge in `pose` (a side, its nose or its
 *  tail) rather than lying flat, so the picture lifts it onto the ground. */
export const POSE_UPRIGHT: Record<AccelPose, boolean> = {
  level: false,
  left: true,
  right: true,
  noseDown: true,
  noseUp: true,
  back: false,
};

/** Where `pose` moves a body point (x right, y toward the tail, z up): the
 *  rotation POSE_TRANSFORM gives CSS, so tests can check each picture. */
export function poseRotate(pose: AccelPose, [x, y, z]: [number, number, number]): [number, number, number] {
  const m = /rotate([XY])\((-?\d+)deg\)/.exec(POSE_TRANSFORM[pose]);
  if (!m) return [x, y, z];
  const a = (Number(m[2]) * Math.PI) / 180;
  const c = Math.round(Math.cos(a));
  const sn = Math.round(Math.sin(a));
  // The CSS rotateX / rotateY matrices.
  return m[1] === "X" ? [x, y * c - z * sn, y * sn + z * c] : [x * c + z * sn, y, -x * sn + z * c];
}

/** Expected attitude (deg) for each pose, to hint when the vehicle looks right. */
const POSE_ATTITUDE: Record<AccelPose, { roll?: number; pitch?: number }> = {
  level: { roll: 0, pitch: 0 },
  left: { roll: -90 },
  right: { roll: 90 },
  noseDown: { pitch: -90 },
  noseUp: { pitch: 90 },
  back: { roll: 180 },
};

/** Whether roll/pitch (radians) look like `pose`, within 25°. */
export function poseMatches(pose: AccelPose, roll: number, pitch: number): boolean {
  const want = POSE_ATTITUDE[pose];
  const r = (roll * 180) / Math.PI;
  const p = (pitch * 180) / Math.PI;
  const angDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
  if (want.pitch !== undefined && Math.abs(p - want.pitch) > 25) return false;
  if (want.roll !== undefined && Math.abs(want.pitch ?? 0) < 60 && angDiff(r, want.roll) > 25) return false;
  return true;
}

/** `cancelling`: the operator stopped it and the vehicle is restarting;
 *  `cancelled`: stopped, nothing saved. */
export type AccelStatus = "idle" | "starting" | "running" | "done" | "failed" | "cancelling" | "cancelled";
export interface AccelState {
  status: AccelStatus;
  pos: number;
  confirmed: number;
  /** When `confirmed` was last sent (ms, Date.now()) and how often it was sent again. */
  confirmedAt?: number;
  resent?: number;
}

/**
 * ArduPilot asks for the position it waits for once a second and goes quiet
 * while it takes the samples. Asked again for the confirmed position this
 * long after confirming it: the confirmation was lost on the link.
 */
export const ACCEL_LOST_MS = 2000;
/** Lost confirmations sent again by themselves; after that the button comes back. */
export const ACCEL_RESENDS = 3;

/** What to do when the vehicle asks for `pos` again: wait (its request
 *  crossed the confirmation), send the confirmation again, or give the
 *  button back so the operator confirms by hand. Pure. */
export function accelLost(a: AccelState, pos: number, now: number): "wait" | "resend" | "ask" {
  if (a.status !== "running" || a.pos !== pos || a.confirmed !== pos || a.confirmedAt === undefined) return "wait";
  if (now - a.confirmedAt < ACCEL_LOST_MS) return "wait";
  return (a.resent ?? 0) < ACCEL_RESENDS ? "resend" : "ask";
}

/** The accelerometer state after the vehicle asks for position `pos`. Pure.
 *  Once stopped, the vehicle's last requests (sent until it restarts) are
 *  ignored, so a cancelled calibration can't come back by itself. ArduPilot
 *  repeats a finished calibration's result once a second until the next one
 *  starts: a result that comes before the first position is the last run's. */
export function accelOnPos(a: AccelState, pos: number): AccelState {
  if (a.status === "cancelling" || a.status === "cancelled") return a;
  if (a.status === "starting" && (pos === ACCEL_SUCCESS || pos === ACCEL_FAILED)) return a;
  if (pos === ACCEL_SUCCESS) return { ...a, status: "done", pos: 0 };
  if (pos === ACCEL_FAILED) return { ...a, status: "failed", pos: 0 };
  if (pos >= 1 && pos <= 6) return { ...a, status: "running", pos };
  return a;
}

/** Compass-motor calibration. `peak`: highest interference seen, %. */
export interface MotState {
  running: boolean;
  status: CompassMotStatus | null;
  peak: number;
  result: CompassMotResult;
}
export const MOT_IDLE: MotState = { running: false, status: null, peak: 0, result: null };

/** The compassmot state after a status message. Pure. */
export function motOnStatus(m: MotState, st: CompassMotStatus): MotState {
  if (!m.running) return m;
  return { ...m, status: st, peak: Math.max(m.peak, st.interference_pct) };
}

/** The compassmot state after a status text: the vehicle's last word ends it. Pure. */
export function motOnText(m: MotState, text: string): MotState {
  if (m.result !== null || (!m.running && !m.status)) return m;
  const r = compassMotOutcome(text);
  return r ? { ...m, running: false, result: r } : m;
}

/** Compass calibration: the newest progress and result of each compass. */
export interface MagState {
  running: boolean;
  progress: Record<number, MagProgress>;
  reports: Record<number, MagReport>;
  autosave: boolean;
}

/** The compass state after a progress message. Pure. A compass that is
 *  collecting samples has no result: one it had is from an earlier attempt. */
export function magOnProgress(m: MagState, p: MagProgress): MagState {
  if (!m.running) return m;
  const { [p.compass_id]: _old, ...reports } = m.reports;
  return { ...m, reports, progress: { ...m.progress, [p.compass_id]: p } };
}

/** The compass state after a result. Pure. ArduPilot repeats the results of a
 *  finished calibration until the next one starts, so a result for a compass
 *  that hasn't made progress in this one is the last calibration's. */
export function magOnReport(m: MagState, r: MagReport): MagState {
  if (!m.progress[r.compass_id]) return m;
  const reports = { ...m.reports, [r.compass_id]: r };
  // Finished once every compass that reported progress has a result.
  return { ...m, reports, running: Object.keys(m.progress).some((id) => !reports[Number(id)]) };
}

/** Whether a start that got no answer did start: its answer got lost, but the
 *  vehicle sends progress. Pure. */
export const magStartedAnyway = (e: unknown, m: MagState) => isCoreError(e) && e.code === "timeout" && m.running && Object.keys(m.progress).length > 0;

interface CalStore {
  accel: AccelState;
  mot: MotState;
  mag: MagState;
  set: (p: Partial<Omit<CalStore, "set">>) => void;
}

export const useCal = create<CalStore>((set) => ({
  accel: { status: "idle", pos: 0, confirmed: 0 },
  mag: { running: false, progress: {}, reports: {}, autosave: true },
  mot: MOT_IDLE,
  set: (p) => set(p),
}));

/** The calibration screens after another drone becomes active. Pure. */
export function calAfterSwitch(s: Pick<CalStore, "accel" | "mag" | "mot">): Pick<CalStore, "accel" | "mag" | "mot"> {
  const accelBusy = s.accel.status === "starting" || s.accel.status === "running" || s.accel.status === "cancelling";
  const magBusy = s.mag.running || magNeedsAccept(s.mag);
  return {
    accel: accelBusy ? s.accel : { status: "idle", pos: 0, confirmed: 0 },
    mag: magBusy ? s.mag : { ...s.mag, progress: {}, reports: {} },
    mot: s.mot.running ? s.mot : MOT_IDLE,
  };
}

let bridged = false;

/** Route calibration events into `useCal`. Safe to call more than once. */
export function startCalBridge() {
  if (bridged) return;
  bridged = true;
  void onCoreEvent((e) => {
    const s = useCal.getState();
    switch (e.type) {
      case "accelCalPos": {
        // The vehicle still asks for the position confirmed seconds ago: the
        // confirmation never got there (a lost packet), so the page would
        // say "Sampling…" forever. Send it again, then give the button back.
        const lost = accelLost(s.accel, e.pos, Date.now());
        if (lost === "resend") {
          s.set({ accel: { ...s.accel, confirmedAt: Date.now(), resent: (s.accel.resent ?? 0) + 1 } });
          void core.accelCalNext(e.pos).catch(() => {});
          break;
        }
        if (lost === "ask") {
          s.set({ accel: { status: "running", pos: e.pos, confirmed: 0 } });
          break;
        }
        const next = accelOnPos(s.accel, e.pos);
        if (next !== s.accel) s.set({ accel: next });
        break;
      }
      case "magCalProgress": {
        const { type: _t, ...p } = e;
        const next = magOnProgress(s.mag, p);
        if (next !== s.mag) s.set({ mag: next });
        break;
      }
      case "magCalReport": {
        const { type: _t, ...r } = e;
        const next = magOnReport(s.mag, r);
        if (next !== s.mag) s.set({ mag: next });
        break;
      }
      case "compassMot": {
        const { type: _t, ...st } = e;
        const next = motOnStatus(s.mot, st);
        if (next !== s.mot) s.set({ mot: next });
        break;
      }
      case "statusText": {
        const next = motOnText(s.mot, e.text);
        if (next !== s.mot) s.set({ mot: next });
        break;
      }
      case "activeVehicle":
        // Another drone: the last drone's result isn't this one's. A running
        // calibration holds its drone (lib/setupVehicle.ts), so only finished
        // states are cleared here.
        s.set(calAfterSwitch(s));
        break;
      // Restarted by itself (a loose plug, a brownout): the vehicle forgot the
      // calibration and won't ask for the next position any more.
      case "vehicleRestarted":
      case "linkClosed":
      case "vehicleLost":
        if (e.type === "vehicleRestarted" && e.sysid !== useApp.getState().t?.sysid) break;
        // A stop in progress ends with the reboot dropping the vehicle: keep
        // saying it was stopped rather than going blank.
        s.set({
          accel: { status: s.accel.status === "cancelling" || s.accel.status === "cancelled" ? "cancelled" : "idle", pos: 0, confirmed: 0 },
          // Cut off half way: what it had so far isn't a result.
          mag: s.mag.running || magNeedsAccept(s.mag) ? { ...s.mag, running: false, progress: {}, reports: {} } : s.mag,
          mot: s.mot.running ? MOT_IDLE : s.mot,
        });
        break;
    }
  });
}

/** MAG_CAL_STATUS values. */
export const MAG_SUCCESS = 4;
export const magFailed = (status: number) => status >= 5;

/** The compass fit is done but not saved yet: it waits for Accept (autosave off). */
export function magNeedsAccept(mag: CalStore["mag"]): boolean {
  const reports = Object.values(mag.reports);
  return !mag.running && reports.length > 0 && reports.every((r) => r.status === MAG_SUCCESS) && reports.some((r) => !r.autosaved);
}


/** The heading typed for a fixed-yaw compass calibration, in degrees, or null
 *  when the field is empty or out of 0..359 (an empty field is not north). */
export function fixedYawDeg(text: string): number | null {
  if (text.trim() === "") return null;
  const v = Number(text.replace(",", "."));
  return Number.isFinite(v) && v >= 0 && v < 360 ? v : null;
}
/** Compass fit quality from the RMS residual (milligauss). ArduPilot's default
 *  acceptance limit (COMPASS_CAL_FIT) is 16. */
export function fitnessGrade(fitness: number): "good" | "ok" | "poor" {
  if (fitness <= 8) return "good";
  if (fitness <= 16) return "ok";
  return "poor";
}

/** Number of filled sectors (of 80) in a MAG_CAL_PROGRESS completion mask. */
export function maskBits(mask: number[]): number {
  let n = 0;
  for (const b of mask) for (let i = 0; i < 8; i++) if (b & (1 << i)) n++;
  return n;
}

// ---------------------------------------------------------------- radio

export interface RcRange {
  min: number;
  max: number;
  trim: number;
}

/** Widen each channel's captured range with a new sample. Zero = no signal. */
export function captureRc(prev: RcRange[], sample: number[], count: number): RcRange[] {
  const out: RcRange[] = [];
  for (let i = 0; i < count; i++) {
    const v = sample[i] ?? 0;
    const p = prev[i];
    if (!v) {
      out.push(p ?? { min: 0, max: 0, trim: 0 });
      continue;
    }
    if (!p || !p.min) out.push({ min: v, max: v, trim: v });
    else out.push({ min: Math.min(p.min, v), max: Math.max(p.max, v), trim: p.trim });
  }
  return out;
}

/** RCn_OPTION of ArduPlane's "Reverse Throttle" switch. */
const AUX_REVERSE_THROTTLE = 64;

/** Where the throttle's trim goes: its low end (the maximum on a reversed channel) or where the stick stands. */
export type ThrottleTrim = "min" | "max" | "stick";

/**
 * How the autopilot reads the throttle's trim. ArduPilot takes it as stop, with
 * reverse below it, on rovers and boats and on a plane with reverse thrust
 * (THR_MIN below 0) unless an RC switch picks reverse. Elsewhere the stick is
 * held low; PX4 checks for exactly that end, which is the maximum when
 * RCn_REV is -1. Pure.
 */
export function throttleTrim(firmware: string | null | undefined, cls: string | null | undefined, p: Record<string, { value: number } | undefined>, ch: number): ThrottleTrim {
  if (firmware === "ardupilot") {
    if (cls === "rover" || cls === "boat") return "stick";
    const switched = () => Array.from({ length: 16 }, (_, i) => p[`RC${i + 1}_OPTION`]?.value).includes(AUX_REVERSE_THROTTLE);
    if (cls === "plane" && (p.THR_MIN?.value ?? 0) < 0 && !switched()) return "stick";
    return p[`RC${ch}_REVERSED`]?.value === 1 ? "max" : "min";
  }
  return p[`RC${ch}_REV`]?.value === -1 ? "max" : "min";
}

/** Set trims from the current (centered) stick positions, the throttle's as `throttle` says. */
export function setTrims(ranges: RcRange[], sample: number[], throttleCh: number, throttle: ThrottleTrim = "min"): RcRange[] {
  return ranges.map((r, i) => {
    if (!r.min) return r;
    const v = i + 1 === throttleCh && throttle !== "stick" ? r[throttle] : sample[i] || r.trim;
    return { ...r, trim: Math.min(r.max, Math.max(r.min, v)) };
  });
}

/** Channels whose captured travel is real (≥ 200 µs), ready to save. */
export function rcResults(ranges: RcRange[]): RcChannelCal[] {
  return ranges.map((r, i) => ({ ch: i + 1, ...r })).filter((r) => r.min >= 800 && r.max <= 2200 && r.max - r.min >= 200);
}

// ---------------------------------------------------------------- flight modes

/** The flight mode slot (1..6) ArduPilot selects for a PWM value. */
export function modeSlot(pwm: number): number {
  if (pwm <= 1230) return 1;
  if (pwm <= 1360) return 2;
  if (pwm <= 1490) return 3;
  if (pwm <= 1620) return 4;
  if (pwm <= 1749) return 5;
  return 6;
}

// ---------------------------------------------------------------- frames

export interface MotorPos {
  /** Output number (SERVOn). */
  out: number;
  /** Degrees clockwise from the nose. */
  angle: number;
  /** Turns clockwise from above; null when the frame doesn't say. */
  cw: boolean | null;
  /** Motor test order: 1 = A, 2 = B... clockwise from the front. */
  test: number;
  /** How far out it sits, 1 (or nothing) at the end of the longest arm. */
  arm?: number;
}

type Raw = [out: number, angle: number, dir: "cw" | "ccw" | null, test: number, arm?: number][];
const m = (raw: Raw): MotorPos[] => raw.map(([out, angle, dir, test, arm]) => ({ out, angle, cw: dir && dir === "cw", test, ...(arm ? { arm } : {}) }));

/** Motor layouts for the common ArduCopter frames, keyed `class:type`
 *  (from AP_MotorsMatrix: angle, yaw factor + = CCW, test order). */
const LAYOUTS: Record<string, MotorPos[]> = {
  "1:0": m([
    [1, 90, "ccw", 2],
    [2, -90, "ccw", 4],
    [3, 0, "cw", 1],
    [4, 180, "cw", 3],
  ]),
  "1:1": m([
    [1, 45, "ccw", 1],
    [2, -135, "ccw", 3],
    [3, -45, "cw", 4],
    [4, 135, "cw", 2],
  ]),
  "1:3": m([
    [1, 45, "cw", 1],
    [2, -135, "cw", 3],
    [3, -45, "ccw", 4],
    [4, 135, "ccw", 2],
  ]),
  // V: X positions with different yaw factors (+ = CCW in AP_MotorsMatrix).
  "1:2": m([
    [1, 45, "ccw", 1],
    [2, -135, "ccw", 3],
    [3, -45, "cw", 4],
    [4, 135, "cw", 2],
  ]),
  // Plus with reversed motors.
  "1:6": m([
    [1, 90, "cw", 2],
    [2, -90, "cw", 4],
    [3, 0, "ccw", 1],
    [4, 180, "ccw", 3],
  ]),
  // Betaflight X: output 1 is the rear right motor.
  "1:12": m([
    [1, 135, "cw", 2],
    [2, 45, "ccw", 1],
    [3, -135, "ccw", 3],
    [4, -45, "cw", 4],
  ]),
  "1:13": m([
    [1, 45, "ccw", 1],
    [2, -45, "cw", 4],
    [3, -135, "ccw", 3],
    [4, 135, "cw", 2],
  ]),
  "1:14": m([
    [1, 45, "ccw", 1],
    [2, 135, "cw", 2],
    [3, -135, "ccw", 3],
    [4, -45, "cw", 4],
  ]),
  // Betaflight X, reversed motors.
  "1:18": m([
    [1, 135, "ccw", 2],
    [2, 45, "cw", 1],
    [3, -135, "cw", 3],
    [4, -45, "ccw", 4],
  ]),
  "2:0": m([
    [1, 0, "cw", 1],
    [2, 180, "ccw", 4],
    [3, -120, "cw", 5],
    [4, 60, "ccw", 2],
    [5, -60, "ccw", 6],
    [6, 120, "cw", 3],
  ]),
  "2:1": m([
    [1, 90, "cw", 2],
    [2, -90, "ccw", 5],
    [3, -30, "cw", 6],
    [4, 150, "ccw", 3],
    [5, 30, "ccw", 1],
    [6, -150, "cw", 4],
  ]),
  "3:0": m([
    [1, 0, "cw", 1],
    [2, 180, "cw", 5],
    [3, 45, "ccw", 2],
    [4, 135, "ccw", 4],
    [5, -45, "ccw", 8],
    [6, -135, "ccw", 6],
    [7, -90, "cw", 7],
    [8, 90, "cw", 3],
  ]),
  "3:1": m([
    [1, 22.5, "cw", 1],
    [2, -157.5, "cw", 5],
    [3, 67.5, "ccw", 2],
    [4, 157.5, "ccw", 4],
    [5, -22.5, "ccw", 8],
    [6, -112.5, "ccw", 6],
    [7, -67.5, "cw", 7],
    [8, 112.5, "cw", 3],
  ]),
  // Quad NYT PLUS
  "1:16": m([
    [1, 90, null, 2],
    [2, -90, null, 4],
    [3, 0, null, 1],
    [4, 180, null, 3],
  ]),
  // Quad NYT X
  "1:17": m([
    [1, 45, null, 1],
    [2, -135, null, 3],
    [3, -45, null, 4],
    [4, 135, null, 2],
  ]),
  // Quad Y4
  "1:19": m([
    [1, 45, "ccw", 1],
    [2, -180, "cw", 2, 0.71],
    [3, -180, "ccw", 3, 0.71],
    [4, -45, "cw", 4],
  ]),
  // Hexa H
  "2:3": m([
    [1, 90, "cw", 2, 0.71],
    [2, -90, "ccw", 5, 0.71],
    [3, -45, "cw", 6],
    [4, 135, "ccw", 3],
    [5, 45, "ccw", 1],
    [6, -135, "cw", 4],
  ]),
  // Hexa DJI X
  "2:13": m([
    [1, 30, "ccw", 1],
    [2, -30, "cw", 6],
    [3, -90, "ccw", 5],
    [4, -150, "cw", 4],
    [5, 150, "ccw", 3],
    [6, 90, "cw", 2],
  ]),
  // Hexa CW X
  "2:14": m([
    [1, 30, "ccw", 1],
    [2, 90, "cw", 2],
    [3, 150, "ccw", 3],
    [4, -150, "cw", 4],
    [5, -90, "ccw", 5],
    [6, -30, "cw", 6],
  ]),
  // Octa V
  "3:2": m([
    [1, -67.7, "cw", 7, 0.63],
    [2, 115.5, "cw", 3, 0.53],
    [3, -115.5, "ccw", 6, 0.53],
    [4, 153.4, "ccw", 4, 0.79],
    [5, -45, "ccw", 8],
    [6, 67.7, "ccw", 2, 0.63],
    [7, 45, "cw", 1],
    [8, -153.4, "cw", 5, 0.79],
  ]),
  // Octa H
  "3:3": m([
    [1, 45, "cw", 1],
    [2, -135, "cw", 5],
    [3, 71.6, "ccw", 2, 0.75],
    [4, 135, "ccw", 4],
    [5, -45, "ccw", 8],
    [6, -108.4, "ccw", 6, 0.75],
    [7, -71.6, "cw", 7, 0.75],
    [8, 108.4, "cw", 3, 0.75],
  ]),
  // Octa I
  "3:15": m([
    [1, -161.6, "cw", 5, 0.75],
    [2, 18.4, "cw", 1, 0.75],
    [3, -135, "ccw", 6],
    [4, -18.4, "ccw", 8, 0.75],
    [5, 161.6, "ccw", 4, 0.75],
    [6, 45, "ccw", 2],
    [7, 135, "cw", 3],
    [8, -45, "cw", 7],
  ]),
  // Octa DJI X
  "3:13": m([
    [1, 22.5, "ccw", 1],
    [2, -22.5, "cw", 8],
    [3, -67.5, "ccw", 7],
    [4, -112.5, "cw", 6],
    [5, -157.5, "ccw", 5],
    [6, 157.5, "cw", 4],
    [7, 112.5, "ccw", 3],
    [8, 67.5, "cw", 2],
  ]),
  // Octa CW X
  "3:14": m([
    [1, 22.5, "ccw", 1],
    [2, 67.5, "cw", 2],
    [3, 112.5, "ccw", 3],
    [4, 157.5, "cw", 4],
    [5, -157.5, "ccw", 5],
    [6, -112.5, "cw", 6],
    [7, -67.5, "ccw", 7],
    [8, -22.5, "cw", 8],
  ]),
  // Octaquad PLUS
  "4:0": m([
    [1, 0, "ccw", 1],
    [2, -90, "cw", 7],
    [3, 180, "ccw", 5],
    [4, 90, "cw", 3],
    [5, -90, "ccw", 8],
    [6, 0, "cw", 2],
    [7, 90, "ccw", 4],
    [8, 180, "cw", 6],
  ]),
  // Octaquad X
  "4:1": m([
    [1, 45, "ccw", 1],
    [2, -45, "cw", 7],
    [3, -135, "ccw", 5],
    [4, 135, "cw", 3],
    [5, -45, "ccw", 8],
    [6, 45, "cw", 2],
    [7, 135, "ccw", 4],
    [8, -135, "cw", 6],
  ]),
  // Octaquad V
  "4:2": m([
    [1, 45, "ccw", 1],
    [2, -45, "cw", 7],
    [3, -135, "ccw", 5],
    [4, 135, "cw", 3],
    [5, -45, "ccw", 8],
    [6, 45, "cw", 2],
    [7, 135, "ccw", 4],
    [8, -135, "cw", 6],
  ]),
  // Octaquad H
  "4:3": m([
    [1, 45, "cw", 1],
    [2, -45, "ccw", 7],
    [3, -135, "cw", 5],
    [4, 135, "ccw", 3],
    [5, -45, "cw", 8],
    [6, 45, "ccw", 2],
    [7, 135, "cw", 4],
    [8, -135, "ccw", 6],
  ]),
  // Octaquad CW X
  "4:14": m([
    [1, 45, "ccw", 1],
    [2, 45, "cw", 2],
    [3, 135, "cw", 3],
    [4, 135, "ccw", 4],
    [5, -135, "ccw", 5],
    [6, -135, "cw", 6],
    [7, -45, "cw", 7],
    [8, -45, "ccw", 8],
  ]),
  // Octaquad BF X
  "4:12": m([
    [1, 135, "cw", 3],
    [2, 45, "ccw", 1],
    [3, -135, "ccw", 5],
    [4, -45, "cw", 7],
    [5, 135, "ccw", 4],
    [6, 45, "cw", 2],
    [7, -135, "cw", 6],
    [8, -45, "ccw", 8],
  ]),
  // Octaquad BF X REV
  "4:18": m([
    [1, 135, "ccw", 3],
    [2, 45, "cw", 1],
    [3, -135, "cw", 5],
    [4, -45, "ccw", 7],
    [5, 135, "cw", 4],
    [6, 45, "ccw", 2],
    [7, -135, "ccw", 6],
    [8, -45, "cw", 8],
  ]),
  // Dodecahexa PLUS
  "12:0": m([
    [1, 0, "ccw", 1],
    [2, 0, "cw", 2],
    [3, 60, "cw", 3],
    [4, 60, "ccw", 4],
    [5, 120, "ccw", 5],
    [6, 120, "cw", 6],
    [7, 180, "cw", 7],
    [8, 180, "ccw", 8],
    [9, -120, "ccw", 9],
    [10, -120, "cw", 10],
    [11, -60, "cw", 11],
    [12, -60, "ccw", 12],
  ]),
  // Dodecahexa X
  "12:1": m([
    [1, 30, "ccw", 1],
    [2, 30, "cw", 2],
    [3, 90, "cw", 3],
    [4, 90, "ccw", 4],
    [5, 150, "ccw", 5],
    [6, 150, "cw", 6],
    [7, -150, "cw", 7],
    [8, -150, "ccw", 8],
    [9, -90, "ccw", 9],
    [10, -90, "cw", 10],
    [11, -30, "cw", 11],
    [12, -30, "ccw", 12],
  ]),
  // Deca PLUS
  "14:0": m([
    [1, 0, "ccw", 1],
    [2, 36, "cw", 2],
    [3, 72, "ccw", 3],
    [4, 108, "cw", 4],
    [5, 144, "ccw", 5],
    [6, 180, "cw", 6],
    [7, -144, "ccw", 7],
    [8, -108, "cw", 8],
    [9, -72, "ccw", 9],
    [10, -36, "cw", 10],
  ]),
  // Deca X
  "14:1": m([
    [1, 18, "ccw", 1],
    [2, 54, "cw", 2],
    [3, 90, "ccw", 3],
    [4, 126, "cw", 4],
    [5, 162, "ccw", 5],
    [6, -162, "cw", 6],
    [7, -126, "ccw", 7],
    [8, -90, "cw", 8],
    [9, -54, "ccw", 9],
    [10, -18, "cw", 10],
  ]),
  // Deca CW X
  "14:14": m([
    [1, 18, "ccw", 1],
    [2, 54, "cw", 2],
    [3, 90, "ccw", 3],
    [4, 126, "cw", 4],
    [5, 162, "ccw", 5],
    [6, -162, "cw", 6],
    [7, -126, "ccw", 7],
    [8, -90, "cw", 8],
    [9, -54, "ccw", 9],
    [10, -18, "cw", 10],
  ]),
  // Y6: two motors on each of three arms. Y6B is the one with every upper motor turning the same way.
  "5:10": m([
    [1, 60, "cw", 1],
    [2, 60, "ccw", 2],
    [3, 180, "cw", 3],
    [4, 180, "ccw", 4],
    [5, -60, "cw", 5],
    [6, -60, "ccw", 6],
  ]),
  // Y6F.
  "5:11": m([
    [1, 180, "ccw", 3],
    [2, 60, "ccw", 1],
    [3, -60, "ccw", 5],
    [4, 180, "cw", 4],
    [5, 60, "cw", 2],
    [6, -60, "cw", 6],
  ]),
};
/** Y6 with any other frame type. */
const Y6: MotorPos[] = m([
  [1, 60, "ccw", 2],
  [2, -60, "cw", 5],
  [3, -60, "ccw", 6],
  [4, 180, "cw", 4],
  [5, 60, "cw", 1],
  [6, 180, "ccw", 3],
]);
/** A tricopter, any type (AP_MotorsTri). Test 3 is the tail servo, and the motors may turn either way. */
const TRI: MotorPos[] = m([
  [1, 60, null, 1],
  [2, -60, null, 4],
  [4, 180, null, 2],
]);

/** FRAME_TYPE 6 turns a tricopter around: one motor in front, two behind. */
const TRI_REVERSED: MotorPos[] = m([
  [1, 120, null, 3],
  [2, -120, null, 4],
  [4, 0, null, 1],
]);

export function frameLayout(frameClass: number, frameType: number): MotorPos[] | null {
  if (frameClass === 7 && frameType === 6) return TRI_REVERSED;
  return LAYOUTS[`${frameClass}:${frameType}`] ?? (frameClass === 5 ? Y6 : frameClass === 7 ? TRI : null);
}

/** What a motor test turns when, ms from its start: `count` motors from
 *  `first` on, `secs` each, null for none. ArduPilot waits half of `secs`
 *  between two motors (motor_test.cpp in ArduCopter and ArduPlane). The last
 *  step is the end of the test. */
export function motorTestSteps(first: number, secs: number, count = 1): { at: number; motor: number | null }[] {
  return Array.from({ length: count }, (_, i) => {
    const at = i * 1.5 * secs * 1000;
    return [
      { at, motor: first + i },
      { at: at + secs * 1000, motor: null },
    ];
  }).flat();
}

/** The motors a test has turned by `at` ms, the running one included. */
export function turnedBy(steps: { at: number; motor: number | null }[], at: number): number[] {
  return steps.flatMap((s) => (s.motor !== null && s.at <= at ? [s.motor] : []));
}

/** Motors per ArduCopter FRAME_CLASS (matches the core's `motor_count`). */
export function motorCount(frameClass: number): number {
  const n: Record<number, number> = { 1: 4, 2: 6, 3: 8, 4: 8, 5: 6, 7: 3, 8: 1, 9: 2, 10: 2, 11: 2, 12: 12, 13: 4, 14: 10 };
  return n[frameClass] ?? 4;
}

/** Tests the vehicle's motor test has for a frame without a layout. Singles
 *  and coaxes move their four flaps before the motors (5 and 6); a bicopter or
 *  tailsitter takes right motor, right tilt, left motor, left tilt
 *  (_output_test_seq in AP_MotorsSingle, AP_MotorsCoax, AP_MotorsTailsitter). */
export function motorTestCount(frameClass: number): number {
  return ({ 8: 6, 9: 6, 10: 4 } as Record<number, number>)[frameClass] ?? motorCount(frameClass);
}

/** Two motors on one arm, one above the other: the one tested first is the upper one. */
export function motorPair(layout: MotorPos[], m: MotorPos): "upper" | "lower" | null {
  const pair = layout.filter((x) => Math.abs(x.angle - m.angle) < 1 && Math.abs((x.arm ?? 1) - (m.arm ?? 1)) < 0.05);
  return pair.length < 2 ? null : pair.every((x) => x.test >= m.test) ? "upper" : "lower";
}

export const motorLetter = (test: number) => String.fromCharCode(64 + test);

/** Why PX4 ignores the radio, or null when it uses it: PX4 takes RC input only
 *  once RC_CHAN_CNT (set by a radio calibration) is non-zero and at least one
 *  of roll, pitch, throttle and yaw has a channel. Pure. */
export function px4RadioIgnored(params: Record<string, { value: number } | undefined>): "notCalibrated" | "noSticks" | null {
  if (!((params.RC_CHAN_CNT?.value ?? 0) > 0)) return "notCalibrated";
  const mapped = ["ROLL", "PITCH", "THROTTLE", "YAW"].some((r) => (params[`RC_MAP_${r}`]?.value ?? 0) > 0);
  return mapped ? null : "noSticks";
}
