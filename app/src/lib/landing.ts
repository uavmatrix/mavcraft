// Landing patterns for planes and VTOL planes in the Plan view: a loiter that
// descends to the approach altitude, then a straight final to the touchdown
// point, flown as a fixed-wing glide or as a vertical (VTOL) landing.
//
// The pattern is held as the touchdown point, the final approach course, the
// length of the final and the loiter. The loiter centre sits beside the final
// so the plane leaves the circle on a tangent that lines up with the runway.
// Geometry is done in the survey's flat-earth frame (metres east/north).
//
// Items, per vehicle (all from `SurveyVehicle`, which reads the core's kind):
//   DO_LAND_START        at the loiter: Return (RTL_AUTOLAND / RTL_TYPE) jumps here
//   camera stops         only for the camera commands the mission starts
//   NAV_LOITER_TO_ALT    circle down to the approach altitude, leave on the tangent
//     (or NAV_WAYPOINT at the start of the final, without the loiter)
//   NAV_LAND             fixed-wing touchdown, or
//   NAV_VTOL_LAND        transition to hover over the point and land vertically
import type { MissionItem } from "./core";
import { CMD, FRAME_MISSION, FRAME_RELATIVE } from "./mission";
import { paramValue, type Params } from "./paramNames";
import { frameAt, framesFor, type LatLon, type SurveyVehicle } from "./survey";

export type LandingKind = "fixedwing" | "vtol";

export const CMD_LOITER_TO_ALT = 31;
export const CMD_VTOL_LAND = 85;
export const CMD_DO_LAND_START = 189;
const CMD_CAM_TRIGG_DIST = 206;
const CMD_IMAGE_START = 2000;
const CMD_IMAGE_STOP = 2001;
const CMD_VIDEO_START = 2500;
const CMD_VIDEO_STOP = 2501;

export interface LandingPattern {
  kind: LandingKind;
  /** Touchdown point. */
  land: LatLon;
  /** Final approach course: the direction the plane flies on final, degrees from north. */
  heading: number;
  /** Length of the final, from leaving the loiter to touchdown, m. */
  final: number;
  /** Altitude the plane circles down to and starts the final at, m. */
  approachAlt: number;
  /** Touchdown altitude (fixed-wing), m in the same frame. Usually 0. */
  landAlt: number;
  /** Loiter radius, m. */
  radius: number;
  /** Loiter direction: counter-clockwise. */
  ccw: boolean;
  /** Circle down at the loiter; off: a plain waypoint at the start of the final. */
  loiter: boolean;
  /** The speed set for the approach, from a QGroundControl plan: kept as it is, right after the landing start. */
  speed?: MissionItem;
}

export interface LandingSettings {
  /** Altitude frame: 3 relative to home, 10 above terrain (ArduPilot only). */
  frame: number;
  /** Stop the camera commands the mission started, before the landing. */
  stopCamera: boolean;
}

export const LANDING_SETTINGS: LandingSettings = { frame: FRAME_RELATIVE, stopCamera: true };

/**
 * Starting values, per kind. A fixed-wing final of 400 m from 40 m is a 5.7°
 * glide; longer where the vehicle takes no steeper one than `maxSlope`.
 */
export function defaultPattern(kind: LandingKind, land: LatLon, heading: number, maxSlope?: number): LandingPattern {
  const p = { kind, land, heading, approachAlt: 40, landAlt: 0, radius: 80, ccw: false, loiter: true };
  if (kind === "vtol") return { ...p, final: 300 };
  return withinSlope({ ...p, final: 400 }, maxSlope);
}

/** The pattern with a final long enough for the vehicle's steepest glide. */
export function withinSlope(p: LandingPattern, maxSlope?: number): LandingPattern {
  if (p.kind === "vtol" || maxSlope === undefined) return p;
  return { ...p, final: Math.max(p.final, Math.ceil(finalForSlope(p, maxSlope) / 10) * 10) };
}

// ------------------------------------------------------------------ vehicles

/** Which landings a vehicle can fly. Only planes; a VTOL can land either way. Unknown VTOL: fixed-wing only. */
export function landingKindsFor(v: SurveyVehicle | null): LandingKind[] {
  if (!v || v.family !== "plane") return [];
  return v.vtol === true ? ["vtol", "fixedwing"] : ["fixedwing"];
}

// ------------------------------------------------------------------ geometry

export interface LandingGeometry {
  /** Where the plane leaves the loiter (start of the final). */
  exit: LatLon;
  /** Loiter centre. */
  loiter: LatLon;
  /** A point past touchdown along the course (rollout, for drawing). */
  rollout: LatLon;
  /** Glide slope of the final, degrees (fixed-wing). */
  slope: number;
  /** Loiter centre to touchdown, m. */
  loiterDist: number;
}

const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;
const norm360 = (d: number) => ((d % 360) + 360) % 360;

export function landingGeometry(p: LandingPattern): LandingGeometry {
  const f = frameAt(p.land);
  const h = rad(p.heading);
  // u: along the final; right: 90° clockwise from it.
  const u = { x: Math.sin(h), y: Math.cos(h) };
  const right = { x: Math.cos(h), y: -Math.sin(h) };
  const g = Math.max(1, p.final);
  const exit = { x: -g * u.x, y: -g * u.y };
  // Flying clockwise the centre is on the right of the track, counter-clockwise on the left.
  const s = (p.ccw ? -1 : 1) * Math.max(0, p.radius);
  const loiter = p.loiter ? { x: exit.x + s * right.x, y: exit.y + s * right.y } : exit;
  const rollout = { x: u.x * Math.min(150, g * 0.25), y: u.y * Math.min(150, g * 0.25) };
  return {
    exit: f.from(exit),
    loiter: f.from(loiter),
    rollout: f.from(rollout),
    slope: deg(Math.atan2(Math.max(0, p.approachAlt - p.landAlt), g)),
    loiterDist: Math.hypot(loiter.x, loiter.y),
  };
}

/**
 * The pattern with its loiter centre dragged to `c`, keeping touchdown, radius
 * and direction: the course and final length follow so the tangent still
 * meets the touchdown point. Without a loiter, `c` is the start of the final.
 */
export function withLoiterAt(p: LandingPattern, c: LatLon): LandingPattern {
  const f = frameAt(p.land);
  const w = f.to(c);
  const r = p.loiter ? Math.max(0, p.radius) : 0;
  const d = Math.max(Math.hypot(w.x, w.y), r + 20);
  const g = Math.sqrt(d * d - r * r);
  const s = p.ccw ? -1 : 1;
  // w = g·(-u) + s·r·right, and right is 90° anticlockwise of -u, so the
  // bearing of w is the course + 180° - atan2(s·r, g).
  const bw = deg(Math.atan2(w.x, w.y));
  const heading = norm360(bw - 180 + deg(Math.atan2(s * r, g)));
  return { ...p, heading: norm360(Math.round(heading * 10) / 10), final: Math.round(g) };
}

/** The final length that gives a glide slope of `slope` degrees. */
export function finalForSlope(p: LandingPattern, slope: number): number {
  const dz = Math.max(0, p.approachAlt - p.landAlt);
  const t = Math.tan(rad(Math.min(45, Math.max(0.5, slope))));
  return Math.max(20, Math.round(dz / t));
}

/**
 * The steepest final the vehicle starts a mission with, degrees. PX4 checks
 * it against FW_LND_ANG (5° unless changed); ArduPilot takes any.
 */
export function maxLandingSlope(v: SurveyVehicle | null, params: Params): number | undefined {
  if (v?.firmware !== "px4") return undefined;
  const set = paramValue(params, "FW_LND_ANG", "px4");
  return set !== undefined && set > 0 ? set : 5;
}

export type LandingWarning = "refused" | "steep" | "shallow" | "shortVtol" | "lowLoiter";

/** Things that make the pattern hard to fly, for the card. */
export function landingWarnings(p: LandingPattern, maxSlope?: number): LandingWarning[] {
  const out: LandingWarning[] = [];
  const g = landingGeometry(p);
  if (p.kind === "fixedwing") {
    // PX4 allows 0.1° for rounding.
    if (maxSlope !== undefined && g.slope > maxSlope + 0.1) out.push("refused");
    else if (g.slope > 8) out.push("steep");
    else if (g.slope < 2) out.push("shallow");
  } else if (p.final < 150) out.push("shortVtol");
  if (p.approachAlt < 15) out.push("lowLoiter");
  return out;
}

// ------------------------------------------------------------------ items

function item(command: number, frame: number, p: [number, number, number, number], x = 0, y = 0, z = 0): MissionItem {
  return { seq: 0, frame, command, autocontinue: true, param1: p[0], param2: p[1], param3: p[2], param4: p[3], x, y, z };
}

/** The stops for the camera commands `mission` uses (and leaves running). */
export function cameraStops(mission: MissionItem[]): MissionItem[] {
  const out: MissionItem[] = [];
  const has = (c: number, on?: (it: MissionItem) => boolean) => mission.some((it) => it.command === c && (!on || on(it)));
  if (has(CMD_CAM_TRIGG_DIST, (it) => it.param1 > 0)) out.push(item(CMD_CAM_TRIGG_DIST, FRAME_MISSION, [0, 0, 0, 0]));
  if (has(CMD_IMAGE_START)) out.push(item(CMD_IMAGE_STOP, FRAME_MISSION, [0, 0, 0, 0]));
  if (has(CMD_VIDEO_START)) out.push(item(CMD_VIDEO_STOP, FRAME_MISSION, [0, 0, 0, 0]));
  return out;
}

/** Mission items for the landing, for this vehicle. `before` is the mission ahead of it (for the camera stops). */
export function landingItems(p: LandingPattern, s: LandingSettings, v: SurveyVehicle, before: MissionItem[]): MissionItem[] {
  const frame = framesFor(v).includes(s.frame) ? s.frame : FRAME_RELATIVE;
  const g = landingGeometry(p);
  const px4 = v.firmware === "px4";
  const out: MissionItem[] = [];
  // The landing sequence starts here. ArduPilot picks the DO_LAND_START
  // nearest the plane, so it carries the loiter's position.
  out.push(item(CMD_DO_LAND_START, frame, [0, 0, 0, 0], g.loiter.lat, g.loiter.lon, 0));
  if (p.speed) out.push(p.speed);
  if (s.stopCamera) out.push(...cameraStops(before));
  const za = Math.max(0, p.approachAlt);
  if (p.loiter) {
    // Radius < 0 circles counter-clockwise. param4 = 1: the final is tracked
    // from the exit point, not from the centre. PX4 reads param1 as "leave on
    // heading" (ArduPilot always does, and hands param1 back as 0).
    const r = (p.ccw ? -1 : 1) * Math.max(1, Math.round(p.radius));
    out.push(item(CMD_LOITER_TO_ALT, frame, [px4 ? 1 : 0, r, 0, 1], g.loiter.lat, g.loiter.lon, za));
  } else {
    out.push(item(CMD.NAV_WAYPOINT, frame, [0, 0, 0, 0], g.exit.lat, g.exit.lon, za));
  }
  if (p.kind === "vtol") {
    // PX4 takes the approach altitude in param3; ArduPilot ignores it (and hands back 0).
    out.push(item(CMD_VTOL_LAND, frame, [0, 0, px4 ? za : 0, 0], p.land.lat, p.land.lon, 0));
  } else {
    out.push(item(CMD.NAV_LAND, frame, [0, 0, 0, 0], p.land.lat, p.land.lon, Math.max(0, p.landAlt)));
  }
  return out;
}

// ------------------------------------------------------------------ reading a mission

const CLOSERS = new Set<number>([CMD.NAV_RETURN_TO_LAUNCH, CMD.NAV_LAND, CMD_VTOL_LAND]);

/**
 * Where a new part of the route goes: before what closes the mission, else at
 * the end. A landing is closed off as a whole, from its DO_LAND_START (or the
 * loiter straight before it) on: Return jumps to that row and flies everything
 * after it, so a survey between the loiter and the landing would be flown then.
 */
export function routeEnd(mission: MissionItem[]): number {
  let at = mission.length;
  while (at > 1 && CLOSERS.has(mission[at - 1].command)) {
    at--;
    if (mission[at].command === CMD.NAV_RETURN_TO_LAUNCH) continue;
    let s = at - 1;
    while (s >= 1 && mission[s].command !== CMD_DO_LAND_START && !CLOSERS.has(mission[s].command)) s--;
    if (s >= 1 && mission[s].command === CMD_DO_LAND_START) at = s;
    else if (at > 1 && mission[at - 1].command === CMD_LOITER_TO_ALT) at--;
  }
  return Math.max(1, at);
}

export interface FoundLanding {
  /** First row (DO_LAND_START, or the loiter when there is none) and the number of rows. */
  start: number;
  count: number;
  pattern: LandingPattern;
  frame: number;
  stopCamera: boolean;
}

const STOPS = new Set([CMD_CAM_TRIGG_DIST, CMD_IMAGE_STOP, CMD_VIDEO_STOP]);

/**
 * The last landing pattern in a mission, so a downloaded or opened plan can be
 * edited: [DO_LAND_START [speed]] [camera stops] LOITER_TO_ALT|WAYPOINT LAND|VTOL_LAND.
 * A loiter straight before a landing counts without DO_LAND_START; a waypoint doesn't.
 */
export function findLanding(mission: MissionItem[]): FoundLanding | null {
  for (let i = mission.length - 1; i >= 2; i--) {
    const land = mission[i];
    if (land.command !== CMD.NAV_LAND && land.command !== CMD_VTOL_LAND) continue;
    if (land.x === 0 && land.y === 0) return null;
    const app = mission[i - 1];
    if (app.command !== CMD_LOITER_TO_ALT && app.command !== CMD.NAV_WAYPOINT) return null;
    if (app.x === 0 && app.y === 0) return null;
    let start = i - 1;
    let stops = 0;
    while (start - 1 >= 1 && STOPS.has(mission[start - 1].command) && (mission[start - 1].command !== CMD_CAM_TRIGG_DIST || mission[start - 1].param1 === 0)) {
      start--;
      stops++;
    }
    let speed: MissionItem | undefined;
    if (start - 2 >= 1 && mission[start - 1].command === CMD.DO_CHANGE_SPEED && mission[start - 2].command === CMD_DO_LAND_START) speed = mission[--start];
    if (start - 1 >= 1 && mission[start - 1].command === CMD_DO_LAND_START) start--;
    else if (app.command === CMD.NAV_WAYPOINT) return null; // a plain waypoint and LAND: the user's own
    else start += stops; // stops without DO_LAND_START aren't ours
    const kind: LandingKind = land.command === CMD_VTOL_LAND ? "vtol" : "fixedwing";
    const loiter = app.command === CMD_LOITER_TO_ALT;
    const base: LandingPattern = {
      kind,
      land: { lat: land.x, lon: land.y },
      heading: 0,
      final: 0,
      approachAlt: app.z,
      landAlt: kind === "fixedwing" ? land.z : 0,
      radius: loiter ? Math.abs(app.param2) || 80 : 80,
      ccw: loiter && app.param2 < 0,
      loiter,
      ...(speed ? { speed } : {}),
    };
    const pattern = withLoiterAt(base, { lat: app.x, lon: app.y });
    return { start, count: i - start + 1, pattern, frame: app.frame, stopCamera: stops > 0 };
  }
  return null;
}
