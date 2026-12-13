// Missions the assistant drafts: waypoints (given as coordinates, as metres
// from a centre, or as a circle around it) and survey grids, corridors and
// structure scans built with the Plan view's own survey code. The result is
// only a draft: putting it in the Plan view makes it unsaved edits there, and
// the Plan view's own Write button is the only thing that sends it to the
// vehicle. Nothing here talks to the vehicle.
import type { MissionItem } from "../core";
import { CMD, FRAME_MISSION, newWaypoint, renumber } from "../mission";
import { missionStats, type SpeedModel } from "../missionStats";
import { placeSurvey } from "../surveyState";
import {
  defaultShape,
  frameAt,
  kindsFor,
  longestEdgeAngle,
  takeoffProblem,
  vehicleDefaults,
  type LatLon,
  type SurveyKind,
  type SurveySettings,
  type SurveyShape,
  type SurveyVehicle,
} from "../survey";

/** What the Plan view looks like when the question is asked (context.ts). */
export interface PlanContext {
  /** The mission being edited (row 0 is home on ArduPilot). */
  mission: MissionItem[];
  home: LatLon | null;
  /** The vehicle's position: only when the user shares live telemetry. */
  vehicle: LatLon | null;
  /** Centre and rough width (m) of the Plan map, or the Fly map when Plan isn't open. */
  map: { center: LatLon; size: number } | null;
  /** The vehicle the plan is for (connected, else picked in the survey panel). */
  for: SurveyVehicle | null;
  defaultAlt: number;
  defaultFrame: number;
  survey: SurveySettings;
  speeds: SpeedModel;
}

export type CenterRef = "home" | "vehicle" | "map" | { lat: number; lon: number };

export interface MissionRequest {
  center?: CenterRef;
  /** Explicit points. */
  waypoints?: { lat: number; lon: number; alt?: number }[];
  /** Points as metres north and east of the centre. */
  offsets?: { north_m: number; east_m: number; alt?: number }[];
  /** N points on a circle around the centre. */
  circle?: { radius_m: number; count: number; start_bearing_deg?: number; counter_clockwise?: boolean };
  survey?: {
    kind: SurveyKind;
    /** Grid: the area's corners; corridor: the line. As coordinates or as metres from the centre. */
    polygon?: LatLon[];
    polygon_offsets?: { north_m: number; east_m: number }[];
    /** Square side (grid) or length (corridor), m, when no polygon is given. */
    size_m?: number;
    /** Structure scan: footprint radius, standoff, lowest and highest layer, m. */
    radius_m?: number;
    standoff_m?: number;
    bottom_alt?: number;
    top_alt?: number;
    corridor_width_m?: number;
    angle_deg?: number;
    frontlap?: number;
    sidelap?: number;
    speed?: number;
  };
  /** Height above home for new waypoints / the survey, m. */
  alt?: number;
  /** Throw away the current mission first. */
  replace?: boolean;
  /** Add a takeoff first / a return at the end when the mission has none (default true). */
  takeoff?: boolean;
  rtl?: boolean;
}

export interface MissionDraft {
  /** The whole mission after the change. */
  items: MissionItem[];
  /** Rows added. */
  added: number;
  replace: boolean;
  /** For a survey: what the Plan view's survey panel needs to keep it editable. */
  survey?: { shape: SurveyShape; settings: Partial<SurveySettings> };
  summary: {
    waypoints: number;
    distance_m: number | null;
    time_s: number | null;
    max_alt_m: number | null;
    max_from_home_m: number | null;
    photos: number | null;
    survey?: { area_m2: number; lanes: number; lane_spacing_m: number; photo_every_m: number; speed_ms: number; gsd_cm?: number };
  };
  warnings: string[];
}

const TAKEOFFS = new Set<number>([CMD.NAV_TAKEOFF, 84]);
const ENDS = new Set<number>([CMD.NAV_RETURN_TO_LAUNCH, CMD.NAV_LAND, 85]);
/** Furthest a drafted point may be from the centre or home, m: beyond it the model has likely mixed up units. */
export const MAX_REACH_M = 20000;
export const MAX_POINTS = 500;

const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const validLL = (p: { lat?: unknown; lon?: unknown } | null | undefined): p is LatLon => !!p && ok(p.lat) && ok(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && !(p.lat === 0 && p.lon === 0);

function centerOf(ref: CenterRef | undefined, pc: PlanContext): LatLon | string {
  if (ref && typeof ref === "object") return validLL(ref) ? { lat: ref.lat, lon: ref.lon } : "center is not a valid coordinate";
  const want = ref ?? (pc.map ? "map" : pc.home ? "home" : "vehicle");
  if (want === "home") return pc.home ?? "the vehicle has no home position yet; give coordinates or use center \"map\"";
  if (want === "vehicle") return pc.vehicle ?? "the vehicle's position is not shared (live telemetry is off) or not known; use \"home\" or \"map\"";
  if (want === "map") return pc.map?.center ?? pc.home ?? "no map position known; give coordinates";
  return "center must be home, vehicle, map or {lat, lon}";
}

function homeRow(pc: PlanContext): MissionItem {
  const h = pc.mission[0];
  if (h) return h;
  return { seq: 0, frame: 0, command: CMD.NAV_WAYPOINT, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: pc.home?.lat ?? 0, y: pc.home?.lon ?? 0, z: 0 };
}

/** Where new rows go: before a closing RTL/land, else at the end. */
function insertAt(mission: MissionItem[]): number {
  let at = mission.length;
  while (at > 1 && ENDS.has(mission[at - 1].command)) at--;
  return Math.max(1, at);
}

function takeoffRow(v: SurveyVehicle, alt: number, frame: number): MissionItem | null {
  if (takeoffProblem(v)) return null;
  const vtol = v.family === "plane" && v.vtol === true;
  const pitch = v.family === "plane" && !vtol ? 15 : 0;
  return { seq: 0, frame, command: vtol ? 84 : CMD.NAV_TAKEOFF, autocontinue: true, param1: pitch, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: Math.max(5, Math.min(alt, 40)) };
}

const rtlRow = (): MissionItem => ({ seq: 0, frame: FRAME_MISSION, command: CMD.NAV_RETURN_TO_LAUNCH, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: 0 });

/** Build the draft, or say what is wrong with the request. */
export function draftMission(req: MissionRequest, pc: PlanContext): MissionDraft | { error: string } {
  const v = pc.for;
  if (!v) return { error: "MavCraft can't plan for this vehicle type (only ArduPilot and PX4 copters, planes, VTOL, rovers and boats)" };
  const ground = v.family === "ground";
  const alt = ok(req.alt) ? req.alt : pc.defaultAlt;
  if (!ground && (alt < 1 || alt > 5000)) return { error: "alt must be 1 to 5000 m above home" };
  const replace = req.replace === true;
  const base = replace || !pc.mission.length ? [homeRow(pc)] : pc.mission.map((it) => ({ ...it }));
  if ((base[0].x === 0 && base[0].y === 0) && pc.home) base[0] = { ...base[0], x: pc.home.lat, y: pc.home.lon };
  const warnings: string[] = [];
  if (base[0].x === 0 && base[0].y === 0) warnings.push("noHome");

  const kinds = [req.waypoints?.length, req.offsets?.length, req.circle, req.survey].filter(Boolean).length;
  if (kinds !== 1) return { error: "give exactly one of waypoints, offsets, circle or survey" };
  const c = req.waypoints?.length ? null : centerOf(req.center, pc);
  if (typeof c === "string") return { error: c };
  const anchor = c ?? (base[0].x || base[0].y ? { lat: base[0].x, lon: base[0].y } : null);

  const frame = pc.defaultFrame;
  const wpAlt = (a: unknown) => (ground ? 0 : ok(a) ? a : alt);

  if (req.survey) {
    const s = req.survey;
    if (!kindsFor(v).includes(s.kind)) return { error: `${s.kind} surveys need a multirotor; this vehicle can fly ${kindsFor(v).join(", ")}` };
    const f = frameAt(c!);
    const size = ok(s.size_m) ? s.size_m : 200;
    if (size < 10 || size > 5000) return { error: "size_m must be 10 to 5000" };
    const shape = defaultShape(s.kind, c!, size);
    const pts = s.polygon?.length ? s.polygon : s.polygon_offsets?.length ? s.polygon_offsets.map((o) => f.from({ x: o.east_m, y: o.north_m })) : null;
    if (pts) {
      if (!pts.every(validLL)) return { error: "polygon has an invalid point" };
      if (pts.length < (s.kind === "corridor" ? 2 : 3)) return { error: s.kind === "corridor" ? "a corridor needs at least 2 points" : "a survey area needs at least 3 corners" };
      shape.pts = pts.map((p) => ({ lat: p.lat, lon: p.lon }));
    } else if (s.kind === "grid") {
      // A square, not the panel's 0.7 × 1 rectangle: "a 200 m field" means 200 × 200.
      const h = size / 2;
      shape.pts = [{ x: -h, y: h }, { x: h, y: h }, { x: h, y: -h }, { x: -h, y: -h }].map(f.from);
    }
    if (s.kind === "structure" && ok(s.radius_m)) shape.radius = Math.max(1, s.radius_m);
    const settings: Partial<SurveySettings> = { ...vehicleDefaults(v), alt };
    if (ok(s.angle_deg)) settings.angle = s.angle_deg;
    else if (s.kind === "grid") settings.angle = longestEdgeAngle(shape.pts);
    if (ok(s.frontlap)) settings.frontlap = clamp(s.frontlap, 0, 95);
    if (ok(s.sidelap)) settings.sidelap = clamp(s.sidelap, 0, 95);
    if (ok(s.speed)) settings.speed = clamp(s.speed, 0.5, 60);
    if (ok(s.corridor_width_m)) settings.width = clamp(s.corridor_width_m, 5, 2000);
    if (ok(s.standoff_m)) settings.standoff = clamp(s.standoff_m, 1, 200);
    if (ok(s.bottom_alt)) settings.bottomAlt = s.bottom_alt;
    if (ok(s.top_alt)) settings.topAlt = s.top_alt;
    const full = { ...pc.survey, ...settings, takeoffReturn: req.takeoff !== false && req.rtl !== false };
    // The Plan view's own survey placement, so "Put in Plan" gives the same rows.
    const placed = placeSurvey(base, shape, full, v, null, []);
    if (!placed.plan.passes.length) return { error: "the area is too small for even one lane at this height and overlap" };
    const plan = placed.plan;
    const items = placed.mission;
    const added = (JSON.parse(placed.block.rows) as unknown[]).length;
    const survey: MissionDraft["survey"] = { shape, settings: { ...settings, takeoffReturn: full.takeoffReturn } };
    const gsd = plan.stats.geo ? +plan.stats.geo.gsd.toFixed(2) : undefined;
    const surveySummary: MissionDraft["summary"]["survey"] = { area_m2: Math.round(plan.stats.area), lanes: plan.stats.lanes, lane_spacing_m: +plan.stats.laneSpacing.toFixed(1), photo_every_m: +plan.stats.triggerDist.toFixed(1), speed_ms: +plan.stats.speed.toFixed(1), gsd_cm: gsd };
    return finish(items, added, replace, survey, surveySummary, warnings, pc, anchor);
  }

  let pts: { lat: number; lon: number; alt?: number }[];
  if (req.waypoints?.length) {
    if (!req.waypoints.every(validLL)) return { error: "a waypoint has an invalid lat/lon" };
    pts = req.waypoints;
  } else if (req.offsets?.length) {
    const f = frameAt(c!);
    if (!req.offsets.every((o) => ok(o.north_m) && ok(o.east_m))) return { error: "offsets need north_m and east_m numbers" };
    pts = req.offsets.map((o) => ({ ...f.from({ x: o.east_m, y: o.north_m }), alt: o.alt }));
  } else {
    const k = req.circle!;
    if (!ok(k.radius_m) || k.radius_m < 2 || k.radius_m > MAX_REACH_M) return { error: `radius_m must be 2 to ${MAX_REACH_M}` };
    const n = Math.round(k.count);
    if (!(n >= 3 && n <= 64)) return { error: "count must be 3 to 64" };
    const f = frameAt(c!);
    const dir = k.counter_clockwise ? -1 : 1;
    const b0 = ok(k.start_bearing_deg) ? k.start_bearing_deg : 0;
    pts = Array.from({ length: n }, (_, i) => {
      const b = ((b0 + (dir * 360 * i) / n) * Math.PI) / 180;
      return f.from({ x: Math.sin(b) * k.radius_m, y: Math.cos(b) * k.radius_m });
    });
  }
  if (pts.length > MAX_POINTS) return { error: `at most ${MAX_POINTS} waypoints at once` };
  const rows = pts.map((p) => newWaypoint(0, p.lat, p.lon, wpAlt(p.alt), frame));
  const at = insertAt(base);
  const before = base.slice(0, at);
  const after = base.slice(at);
  const pre: MissionItem[] = [];
  const post: MissionItem[] = [];
  if (req.takeoff !== false && !ground && !base.some((it) => TAKEOFFS.has(it.command))) {
    const t = takeoffRow(v, wpAlt(pts[0]?.alt), frame);
    if (t) pre.push(t);
    else if (v.family === "plane") warnings.push("noTakeoff");
  }
  if (req.rtl !== false && !ground && !after.some((it) => ENDS.has(it.command)) && !before.slice(1).some((it) => ENDS.has(it.command))) post.push(rtlRow());
  const items = renumber([...before, ...pre, ...rows, ...after, ...post]);
  return finish(items, pre.length + rows.length + post.length, replace, undefined, undefined, warnings, pc, anchor);
}

function finish(
  items: MissionItem[],
  added: number,
  replace: boolean,
  survey: MissionDraft["survey"],
  surveySummary: MissionDraft["summary"]["survey"],
  warnings: string[],
  pc: PlanContext,
  anchor: LatLon | null,
): MissionDraft | { error: string } {
  // A point far from where the user is looking is almost always a mistake (degrees vs metres, wrong sign).
  const ref = anchor ?? pc.home;
  if (ref) {
    const f = frameAt(ref);
    for (const it of items.slice(1)) {
      if (it.x === 0 && it.y === 0) continue;
      const q = f.to({ lat: it.x, lon: it.y });
      if (Math.hypot(q.x, q.y) > MAX_REACH_M) return { error: `a point is more than ${MAX_REACH_M / 1000} km from the centre; check the coordinates` };
    }
  }
  const st = missionStats(items, pc.speeds);
  if (st && st.maxFromHome > 2000) warnings.push("far");
  return {
    items,
    added,
    replace,
    survey,
    summary: {
      waypoints: items.filter((it) => it.command === CMD.NAV_WAYPOINT).length - 1,
      distance_m: st ? Math.round(st.distance) : null,
      time_s: st ? Math.round(st.time.total) : null,
      max_alt_m: st ? Math.round(st.maxAlt) : null,
      max_from_home_m: st ? Math.round(st.maxFromHome) : null,
      photos: st ? st.photos : null,
      survey: surveySummary,
    },
    warnings,
  };
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}
