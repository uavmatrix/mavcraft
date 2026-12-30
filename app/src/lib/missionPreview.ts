// Mission preview: play or scrub the planned flight before it is flown. A
// ghost vehicle moves along the route with the times from the mission stats
// (missionStats.ts, the same walk that gives the flight time), with where its
// camera looks, the row being flown, height over the ground and the battery
// left at each moment. No vehicle, simulator or recording is needed.
//
// What the vehicle does is taken from the autopilots' own code and docs:
//   - DO rows between two navigation rows run once the first one is done, while
//     the vehicle flies to the second (ArduPilot AP_Mission::advance_current_nav_cmd).
//   - Heading: ArduCopter WP_YAW_BEHAVIOR (default 2: face the next waypoint,
//     hold the heading during RTL; 0 never turns; 3 faces along the course),
//     PX4 MPC_YAW_MODE (default 0: towards the waypoint; 3: along the
//     trajectory). Planes, rovers and boats face along their course.
//   - DO_MOUNT_CONTROL: param1 pitch, param3 yaw, yaw from the nose
//     (ArduCopter ModeAuto::do_mount_control). DO_GIMBAL_MANAGER_PITCHYAW:
//     param1 pitch, param2 yaw, both needed, pitch within ±90; the yaw is from
//     the nose unless flag YAW_LOCK (16, in param5) makes it a compass bearing
//     (AP_Mission::start_command_do_gimbal_manager_pitchyaw). RETRACT and
//     NEUTRAL flags put the gimbal back to where it rests: unknown here.
//   - DO_SET_ROI_LOCATION, DO_SET_ROI (mode 3, a location) point the camera at
//     a place: a gimbal that can pan turns to it, otherwise the copter turns
//     (ArduCopter Mode::AutoYaw::set_roi). DO_SET_ROI_NONE (or an ROI at 0,0) ends it.
// Until the mission aims the camera, it points as the user set in the preview
// (straight down by default): the gimbal's rest position is not in the mission.
import { create } from "zustand";
import type { MissionItem } from "./core";
import { bearingDeg, distanceM } from "./geo";
import { paramValue, type Params } from "./paramNames";
import { definePrefs } from "./prefs";
import type { Track, TrackPoint } from "./missionStats";

const DO_SET_ROI_LOCATION = 195;
const DO_SET_ROI_NONE = 197;
const DO_SET_ROI = 201;
const DO_MOUNT_CONTROL = 205;
const DO_GIMBAL_MANAGER_PITCHYAW = 1000;
const GIMBAL_RETRACT = 1;
const GIMBAL_NEUTRAL = 2;
const GIMBAL_YAW_LOCK = 16;

// ------------------------------------------------------------------ state

export const PREVIEW_SPEEDS = [1, 2, 5, 10, 30, 60] as const;

/** Settings of the preview that last between runs. */
export const usePreviewPrefs = definePrefs("missionPreview", {
  speed: 10 as number,
  /**
   * Camera pitch until the mission sets one, degrees (-90 straight down, 0 ahead).
   * Starts slightly down (-15) so the view shows the horizon and what lies ahead.
   * Named camPitch (was pitch, default -90) so a saved -90 from before doesn't stick.
   */
  camPitch: -15,
  /** Show the camera's view in a card. */
  camera: true,
  /** Leave a footprint on the ground for each picture taken so far. */
  shots: true,
});

/** The preview now: open, playing, where on the timeline. Shared by the bar and every map. */
export const usePreview = create<{ open: boolean; playing: boolean; t: number }>(() => ({ open: false, playing: false, t: 0 }));

export function openPreview(open: boolean) {
  usePreview.setState({ open, playing: false, ...(open ? {} : { t: 0 }) });
}

// ------------------------------------------------------------------ heading

/** How the vehicle points its nose in a mission. */
export type YawRule = "nextWp" | "nextWpHoldRtl" | "course" | "fixed";

/** From the vehicle's firmware, class and parameters. Copters without parameters get the firmware default. */
export function yawRule(params: Params, firmware: string | null | undefined, cls: string | null | undefined): YawRule {
  const copter = cls !== "plane" && cls !== "rover" && cls !== "boat";
  if (!copter) return "course";
  if (firmware === "px4") {
    const m = paramValue(params, "MPC_YAW_MODE", firmware);
    if (m === undefined || m === 0 || m === 4) return "nextWp";
    if (m === 3) return "course";
    // 1 towards home, 2 away from home, 5 fixed: not drawn per leg.
    return "fixed";
  }
  const b = paramValue(params, "WP_YAW_BEHAVIOR", firmware);
  if (b === 0) return "fixed";
  if (b === 1) return "nextWp";
  if (b === 3) return "course";
  return "nextWpHoldRtl";
}

// ------------------------------------------------------------------ camera

/** Where the camera points from a mission row on. Angles in degrees. */
export interface CamState {
  /** Pitch, -90 straight down; null: as the user set in the preview. */
  pitch: number | null;
  /** Yaw: from the nose (`yawEarth` false) or a compass bearing. */
  yaw: number;
  yawEarth: boolean;
  /** Looking at a place, metres over home: overrides pitch and yaw. */
  roi: { lat: number; lon: number; alt: number } | null;
}

const fin = (v: number | null | undefined): v is number => typeof v === "number" && isFinite(v);

/**
 * The camera state while each flight-order position is flown: every DO row
 * before it in flight order has run (see the note at the top).
 * `relAlt` turns an ROI row's height into metres over home.
 */
export function cameraStates(items: MissionItem[], order: number[], relAlt: (it: MissionItem) => number, firmware?: string | null): CamState[] {
  let s: CamState = { pitch: null, yaw: 0, yawEarth: false, roi: null };
  const out: CamState[] = [];
  for (const i of order) {
    out.push(s);
    const it = items[i];
    switch (it.command) {
      case DO_MOUNT_CONTROL:
        if (fin(it.param1)) s = { pitch: it.param1, yaw: fin(it.param3) ? it.param3 : 0, yawEarth: false, roi: null };
        break;
      case DO_GIMBAL_MANAGER_PITCHYAW: {
        const flags = Math.round(it.x); // parameter 5
        if (flags & (GIMBAL_RETRACT | GIMBAL_NEUTRAL)) s = { pitch: null, yaw: 0, yawEarth: false, roi: null };
        else if (fin(it.param1) && fin(it.param2) && Math.abs(it.param1) <= 90 && Math.abs(it.param2) <= 360)
          s = { pitch: it.param1, yaw: it.param2, yawEarth: (flags & GIMBAL_YAW_LOCK) !== 0, roi: null };
        break;
      }
      case DO_SET_ROI_LOCATION:
        s = it.x === 0 && it.y === 0 ? { ...s, roi: null } : { ...s, roi: { lat: it.x, lon: it.y, alt: relAlt(it) } };
        break;
      case DO_SET_ROI:
        // INAV has no such row. param1 is the ROI mode: PX4 looks at the place only with 3 (a
        // location) and lets go with 0. ArduPilot doesn't read it, and Mission Planner leaves it 0.
        if (firmware === "inav") break;
        if ((it.x === 0 && it.y === 0) || (firmware === "px4" && Math.round(it.param1) === 0)) s = { ...s, roi: null };
        else if (firmware !== "px4" || Math.round(it.param1) === 3) s = { ...s, roi: { lat: it.x, lon: it.y, alt: relAlt(it) } };
        break;
      case DO_SET_ROI_NONE:
        s = { ...s, roi: null };
        break;
    }
  }
  return out;
}

/** The camera's pointing at one moment: compass bearing and pitch, degrees. */
export function aimAt(cam: CamState, pose: Pick<Pose, "lat" | "lon" | "alt" | "heading">, defaultPitch: number): { yaw: number; pitch: number; roi: boolean } {
  if (cam.roi) {
    const d = distanceM(pose.lat, pose.lon, cam.roi.lat, cam.roi.lon);
    const yaw = d > 0.5 ? bearingDeg(pose.lat, pose.lon, cam.roi.lat, cam.roi.lon) : pose.heading;
    const pitch = (Math.atan2(cam.roi.alt - pose.alt, Math.max(0.01, d)) * 180) / Math.PI;
    return { yaw, pitch: Math.max(-90, Math.min(90, pitch)), roi: true };
  }
  const yaw = cam.yawEarth ? cam.yaw : pose.heading + cam.yaw;
  return { yaw: ((yaw % 360) + 360) % 360, pitch: cam.pitch ?? defaultPitch, roi: false };
}

// ------------------------------------------------------------------ pose

export interface Pose {
  t: number;
  lat: number;
  lon: number;
  /** Height over home, metres. */
  alt: number;
  /** Nose, degrees from north. */
  heading: number;
  /** Index into the track's flight order, and the mission row. */
  k: number;
  seq: number;
  phase: TrackPoint["phase"];
}

/** Heading at each track point (for the stretch that starts there), by the vehicle's yaw rule. */
export function trackHeadings(track: Track, rule: YawRule): number[] {
  const p = track.points;
  const out = new Array<number>(p.length).fill(0);
  // The direction of the next stretch that moves, from each point.
  const course = new Array<number | null>(p.length).fill(null);
  let next: number | null = null;
  for (let i = p.length - 2; i >= 0; i--) {
    if (distanceM(p[i].lat, p[i].lon, p[i + 1].lat, p[i + 1].lon) > 0.3)
      // Holding the heading in RTL: the flight home is not a leg to turn to.
      next = rule === "nextWpHoldRtl" && p[i].phase === "ret" ? null : bearingDeg(p[i].lat, p[i].lon, p[i + 1].lat, p[i + 1].lon);
    course[i] = next;
  }
  let h = course.find((c) => c !== null) ?? 0;
  const first = h;
  for (let i = 0; i < p.length; i++) {
    const moving = i < p.length - 1 && distanceM(p[i].lat, p[i].lon, p[i + 1].lat, p[i + 1].lon) > 0.3;
    if (rule === "fixed") h = first;
    else if (rule === "nextWpHoldRtl" && p[i].phase === "ret") {
      /* RTL: keep the heading it had */
    } else if (moving) h = bearingDeg(p[i].lat, p[i].lon, p[i + 1].lat, p[i + 1].lon);
    // Facing the next waypoint, a copter turns as soon as the leg starts, even
    // while it is still slowing at the corner: look ahead to where it goes.
    else if (rule !== "course" && course[i] !== null && p[i].phase !== "hold" && p[i].phase !== "climb" && p[i].phase !== "descent") h = course[i]!;
    out[i] = h;
  }
  return out;
}

/** Index of the last track point at or before `t`. */
function indexAt(p: TrackPoint[], t: number): number {
  let lo = 0;
  let hi = p.length - 1;
  if (t <= p[0].t) return 0;
  if (t >= p[hi].t) return hi;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (p[mid].t <= t) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Where the vehicle is `t` seconds into the flight. Null for an empty track. */
export function poseAt(track: Track, headings: number[], t: number): Pose | null {
  const p = track.points;
  if (!p.length) return null;
  const i = indexAt(p, t);
  const a = p[i];
  const b = p[Math.min(i + 1, p.length - 1)];
  const f = b.t > a.t ? Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))) : 0;
  return {
    t: Math.max(0, Math.min(t, p[p.length - 1].t)),
    lat: a.lat + (b.lat - a.lat) * f,
    lon: a.lon + (b.lon - a.lon) * f,
    alt: a.alt + (b.alt - a.alt) * f,
    heading: headings[i] ?? 0,
    k: a.k,
    seq: a.seq,
    phase: a.phase,
  };
}

/** Pictures taken up to `t`: how many. */
export function shotsBefore(track: Track, t: number): number {
  let n = 0;
  for (const s of track.shots) if (s <= t + 1e-9) n++;
  return n;
}

// ------------------------------------------------------------------ footprint

type LL = [number, number];

/**
 * The ground a camera sees: where its four corner rays meet flat ground `agl`
 * metres below it. `yaw` is a compass bearing and `pitch` degrees from level
 * (-90 straight down). `hfov` is across the picture, `vfov` up and down it.
 * A corner ray that points above the horizon, or meets the ground further
 * than `maxRange`, is cut off at `maxRange` (the far edge of the drawing).
 * Corners as [lat, lon], in order: top-left, top-right, bottom-right, bottom-left.
 */
export function aimedFootprint(lat: number, lon: number, agl: number, yaw: number, pitch: number, hfov: number, vfov: number, maxRange = 1000): LL[] | null {
  if (!(agl > 0.2)) return null;
  const D = Math.PI / 180;
  const ps = pitch * D;
  const ys = yaw * D;
  // Camera axes in east-north-up: forward, right, up.
  const fwd = [Math.cos(ps) * Math.sin(ys), Math.cos(ps) * Math.cos(ys), Math.sin(ps)];
  const right = [Math.cos(ys), -Math.sin(ys), 0];
  const up = [right[1] * fwd[2] - right[2] * fwd[1], right[2] * fwd[0] - right[0] * fwd[2], right[0] * fwd[1] - right[1] * fwd[0]];
  const tx = Math.tan((hfov / 2) * D);
  const ty = Math.tan((vfov / 2) * D);
  const mLat = 111320;
  const mLon = 111320 * Math.cos(lat * D);
  return [
    [-tx, ty],
    [tx, ty],
    [tx, -ty],
    [-tx, -ty],
  ].map(([x, y]) => {
    const r = [fwd[0] + right[0] * x + up[0] * y, fwd[1] + right[1] * x + up[1] * y, fwd[2] + right[2] * x + up[2] * y];
    const flat = Math.hypot(r[0], r[1]);
    let s = r[2] < -1e-6 ? agl / -r[2] : Infinity;
    if (s * flat > maxRange) s = flat > 1e-9 ? maxRange / flat : 0;
    return [lat + (r[1] * s) / mLat, lon + (r[0] * s) / mLon] as LL;
  });
}

/** Horizontal and vertical field of view, degrees, of a camera from its sensor and lens. Portrait turns it. */
export function cameraFov(c: { sensorW: number; sensorH: number; focal: number }, portrait = false): { hfov: number; vfov: number } {
  const f = (s: number) => (2 * Math.atan(s / 2 / Math.max(0.01, c.focal)) * 180) / Math.PI;
  const w = f(c.sensorW);
  const h = f(c.sensorH);
  return portrait ? { hfov: h, vfov: w } : { hfov: w, vfov: h };
}

// ------------------------------------------------------------------ battery

/** Battery left at `t`, percent of the pack, from the same current as the flight's estimate. */
export function batteryAt(t: number, b: { capacity: number | null; startPct: number; amps: number | null }): number | null {
  if (!(b.capacity && b.capacity > 0) || !(b.amps && b.amps > 0)) return null;
  const used = (b.amps * 1000 * Math.max(0, t)) / 3600;
  return Math.min(100, Math.max(0, b.startPct)) - (used / b.capacity) * 100;
}

// ------------------------------------------------------------------ frame

/** What every map draws for the preview at the current moment. Null: nothing. */
export interface PreviewFrame {
  lat: number;
  lon: number;
  /** Height over home, and above sea level when the ground at home is known. */
  alt: number;
  amsl: number | null;
  heading: number;
  /** Where the camera points: compass bearing and pitch, degrees. */
  camYaw: number;
  camPitch: number;
  /** The ground the camera sees now, and under each picture taken so far. */
  foot: LL[] | null;
  shots: LL[][];
  /** The vehicle's map icon. */
  icon: string;
}

export const usePreviewFrame = create<{ frame: PreviewFrame | null }>(() => ({ frame: null }));
