// State and pure helpers for vehicle setup and calibration. Calibration events
// from the core land in `useCal`, so a running calibration survives switching
// pages in Setup.
import { create } from "zustand";
import { core, onCoreEvent, type CompassMotStatus, type MagProgress, type MagReport, type RcChannelCal } from "./core";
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
 *  ignored, so a cancelled calibration can't come back by itself. */
export function accelOnPos(a: AccelState, pos: number): AccelState {
  if (a.status === "cancelling" || a.status === "cancelled") return a;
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

interface CalStore {
  accel: AccelState;
  mot: MotState;
  mag: { running: boolean; progress: Record<number, MagProgress>; reports: Record<number, MagReport>; autosave: boolean };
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
        if (!s.mag.running) break;
        const { type: _t, ...p } = e;
        s.set({ mag: { ...s.mag, progress: { ...s.mag.progress, [p.compass_id]: p } } });
        break;
      }
      case "magCalReport": {
        if (!s.mag.running && !Object.keys(s.mag.progress).length) break;
        const { type: _t, ...r } = e;
        const reports = { ...s.mag.reports, [r.compass_id]: r };
        // Finished once every compass that reported progress has a result.
        const ids = Object.keys(s.mag.progress);
        const running = ids.length === 0 || ids.some((id) => !reports[Number(id)]);
        s.set({ mag: { ...s.mag, reports, running } });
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
      case "linkClosed":
      case "vehicleLost":
        // A stop in progress ends with the reboot dropping the vehicle: keep
        // saying it was stopped rather than going blank.
        s.set({
          accel: { status: s.accel.status === "cancelling" || s.accel.status === "cancelled" ? "cancelled" : "idle", pos: 0, confirmed: 0 },
          mag: { ...s.mag, running: false },
          mot: { ...s.mot, running: false },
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

/** Set trims from the current (centered) stick positions. The throttle channel
 *  trims at its minimum, as ArduPilot expects. */
export function setTrims(ranges: RcRange[], sample: number[], throttleCh: number): RcRange[] {
  return ranges.map((r, i) => {
    if (!r.min) return r;
    const v = i + 1 === throttleCh ? r.min : sample[i] || r.trim;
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
  cw: boolean;
  /** Motor test order: 1 = A, 2 = B... clockwise from the front. */
  test: number;
}

type Raw = [out: number, angle: number, dir: "cw" | "ccw", test: number][];
const m = (raw: Raw): MotorPos[] => raw.map(([out, angle, dir, test]) => ({ out, angle, cw: dir === "cw", test }));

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
};

export function frameLayout(frameClass: number, frameType: number): MotorPos[] | null {
  return LAYOUTS[`${frameClass}:${frameType}`] ?? null;
}

/** Motors per ArduCopter FRAME_CLASS (matches the core's `motor_count`). */
export function motorCount(frameClass: number): number {
  const n: Record<number, number> = { 1: 4, 2: 6, 3: 8, 4: 8, 5: 6, 7: 3, 10: 1, 11: 2, 12: 12, 13: 4, 14: 10 };
  return n[frameClass] ?? 4;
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
