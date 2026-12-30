// Missions the assistant drafts: waypoints (given as coordinates, as metres
// from a centre, or as a circle around it) and survey grids, corridors and
// structure scans built with the Plan view's own survey code. The result is
// only a draft: putting it in the Plan view makes it unsaved edits there, and
// the Plan view's own Write button is the only thing that sends it to the
// vehicle. Nothing here talks to the vehicle.
import type { MissionItem } from "../core";
import { CMD, FRAME_MISSION, FRAME_RELATIVE, newWaypoint, renumber, spliceRows } from "../mission";
import { missionStats, type SpeedModel } from "../missionStats";
import { placeSurvey, surveyBlock, type Block } from "../surveyState";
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
  /** Centre (and rough width in m, when known) of the Plan map, or of the Fly map when Plan isn't open. */
  map: { center: LatLon; size: number | null } | null;
  /** The vehicle the plan is for (connected, else picked in the survey panel). */
  for: SurveyVehicle | null;
  defaultAlt: number;
  survey: SurveySettings;
  speeds: SpeedModel;
}

export type CenterRef = "home" | "vehicle" | "map" | { lat: number; lon: number };

/** What happens at a waypoint: wait there, then move a servo (a payload drop). */
export interface PointActions {
  /** Seconds to wait at the point before going on (copters; planes fly through). */
  hold_s?: number;
  /** DO_SET_SERVO right after the point: runs once the vehicle reaches it (and has held). */
  servo?: { channel: number; pwm: number };
}

export const CMD_DO_SET_SERVO = 183;

export interface MissionRequest {
  center?: CenterRef;
  /** Explicit points. */
  waypoints?: ({ lat: number; lon: number; alt?: number } & PointActions)[];
  /** Points as metres north and east of the centre. */
  offsets?: ({ north_m: number; east_m: number; alt?: number } & PointActions)[];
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
  /** For a survey: the shape, every setting it was planned with and its rows, so the survey panel can edit it (Update). */
  survey?: { shape: SurveyShape; settings: SurveySettings; block: Block };
  /** The kind of vehicle it was planned for. */
  for: SurveyVehicle;
  /** The mission it was drafted onto (rows as the vehicle gets them): it is only applied onto that same mission. */
  base: string;
  summary: {
    waypoints: number;
    distance_m: number | null;
    time_s: number | null;
    max_alt_m: number | null;
    max_from_home_m: number | null;
    photos: number | null;
    /** DO_SET_SERVO rows: channel, PWM and the waypoint number they follow. */
    servo?: { channel: number; pwm: number; after_wp: number }[];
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

/** The mission as the vehicle gets it, to tell whether it changed since a draft. */
export function missionKey(items: MissionItem[]): string {
  return JSON.stringify(items.map((it) => [it.command, it.frame, it.param1, it.param2, it.param3, it.param4, it.x, it.y, it.z]));
}

/** Heights the tool accepts, m above home. */
const ALT_MIN = 1;
const ALT_MAX = 5000;
const altOk = (a: number) => a >= ALT_MIN && a <= ALT_MAX;

/**
 * Build the draft, or say what is wrong with the request. Every height is
 * metres above home: rows are written in the relative frame (3), whatever the
 * app's default frame for new waypoints is.
 */
export function draftMission(req: MissionRequest, pc: PlanContext): MissionDraft | { error: string } {
  const v = pc.for;
  if (!v) return { error: "MavCraft can't plan for this vehicle type (only ArduPilot and PX4 copters, planes, VTOL, rovers and boats)" };
  const ground = v.family === "ground";
  const alt = ok(req.alt) ? req.alt : pc.defaultAlt;
  if (!ground && !altOk(alt)) return { error: `alt must be ${ALT_MIN} to ${ALT_MAX} m above home` };
  const replace = req.replace === true;
  const base = replace || !pc.mission.length ? [homeRow(pc)] : pc.mission.map((it) => ({ ...it }));
  if (base[0].x === 0 && base[0].y === 0 && pc.home) base[0] = { ...base[0], x: pc.home.lat, y: pc.home.lon };
  const warnings: string[] = [];
  if (base[0].x === 0 && base[0].y === 0) warnings.push("noHome");
  const wantTakeoff = req.takeoff !== false && !ground;
  const wantRtl = req.rtl !== false && !ground;
  const hasTakeoff = base.some((it) => TAKEOFFS.has(it.command));

  const kinds = [req.waypoints?.length, req.offsets?.length, req.circle, req.survey].filter(Boolean).length;
  if (kinds !== 1) return { error: "give exactly one of waypoints, offsets, circle or survey" };
  const c = req.waypoints?.length ? null : centerOf(req.center, pc);
  if (typeof c === "string") return { error: c };
  const anchor = c ?? (base[0].x || base[0].y ? { lat: base[0].x, lon: base[0].y } : null);
  const source = missionKey(pc.mission);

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
    // Heights above home: the relative frame, never a terrain frame left over in the panel.
    // Nothing left on from the panel that this path doesn't apply: terrain following (needs an elevation read) and one flight per battery.
    const settings: SurveySettings = { ...pc.survey, ...vehicleDefaults(v), alt, frame: FRAME_RELATIVE, terrainFollow: false, split: false, takeoffReturn: wantTakeoff || wantRtl };
    if (ok(s.angle_deg)) settings.angle = s.angle_deg;
    else if (s.kind === "grid") settings.angle = longestEdgeAngle(shape.pts);
    if (ok(s.frontlap)) settings.frontlap = clamp(s.frontlap, 0, 95);
    if (ok(s.sidelap)) settings.sidelap = clamp(s.sidelap, 0, 95);
    if (ok(s.speed)) settings.speed = clamp(s.speed, 0.5, 60);
    if (ok(s.corridor_width_m)) settings.width = clamp(s.corridor_width_m, 5, 2000);
    if (ok(s.standoff_m)) settings.standoff = clamp(s.standoff_m, 1, 200);
    if (ok(s.bottom_alt)) settings.bottomAlt = s.bottom_alt;
    if (ok(s.top_alt)) settings.topAlt = s.top_alt;
    if (s.kind === "structure" && !(altOk(settings.bottomAlt) && altOk(settings.topAlt) && settings.topAlt >= settings.bottomAlt))
      return { error: `structure layers must be ${ALT_MIN} to ${ALT_MAX} m above home, bottom_alt below top_alt (now ${settings.bottomAlt} to ${settings.topAlt})` };
    // The Plan view's own survey placement, so the rows match what its panel would make.
    const placed = placeSurvey(base, shape, settings, v, null, []);
    if (!placed.plan.passes.length) return { error: "the area is too small for even one lane at this height and overlap" };
    const plan = placed.plan;
    let items = placed.mission;
    let start = placed.block.start;
    let count = (JSON.parse(placed.block.rows) as unknown[]).length;
    // Takeoff and return are asked for separately; the panel has one switch for both.
    const drop = (keep: (it: MissionItem) => boolean) => {
      for (let i = start + count - 1; i >= start; i--) {
        if (keep(items[i])) continue;
        items = spliceRows(items, i, 1, []);
        count--;
      }
    };
    if (!wantTakeoff) drop((it) => !TAKEOFFS.has(it.command));
    if (!wantRtl) drop((it) => !ENDS.has(it.command));
    // A new takeoff goes first, right after home, even when the mission already has waypoints.
    const tk = items.slice(start, start + count).findIndex((it) => TAKEOFFS.has(it.command));
    if (tk >= 0 && start > 1) {
      const row = items[start + tk];
      drop((it) => it !== row);
      items = spliceRows(items, 1, 0, [row]);
      start += 1;
    }
    items = renumber(items);
    if (wantTakeoff && !hasTakeoff && !items.some((it) => TAKEOFFS.has(it.command)) && v.family === "plane") warnings.push("noTakeoff");
    const survey: MissionDraft["survey"] = { shape, settings, block: surveyBlock(items, start, count) };
    const gsd = plan.stats.geo ? +plan.stats.geo.gsd.toFixed(2) : undefined;
    const surveySummary: MissionDraft["summary"]["survey"] = { area_m2: Math.round(plan.stats.area), lanes: plan.stats.lanes, lane_spacing_m: +plan.stats.laneSpacing.toFixed(1), photo_every_m: +plan.stats.triggerDist.toFixed(1), speed_ms: +plan.stats.speed.toFixed(1), gsd_cm: gsd };
    return finish(items, items.length - base.length, replace, survey, surveySummary, warnings, pc, anchor, source);
  }

  let pts: ({ lat: number; lon: number; alt?: number } & PointActions)[];
  if (req.waypoints?.length) {
    if (!req.waypoints.every(validLL)) return { error: "a waypoint has an invalid lat/lon" };
    pts = req.waypoints;
  } else if (req.offsets?.length) {
    const f = frameAt(c!);
    if (!req.offsets.every((o) => ok(o.north_m) && ok(o.east_m))) return { error: "offsets need north_m and east_m numbers" };
    pts = req.offsets.map((o) => ({ ...f.from({ x: o.east_m, y: o.north_m }), alt: o.alt, hold_s: o.hold_s, servo: o.servo }));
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
  if (!ground) for (const p of pts) if (p.alt !== undefined && !(ok(p.alt) && altOk(p.alt))) return { error: `every point's alt must be ${ALT_MIN} to ${ALT_MAX} m above home` };
  const wpAlt = (a: number | undefined) => (ground ? 0 : ok(a) ? a : alt);
  // Servo actions at points: checked first, a wrong channel must not reach the plan.
  for (const p of pts) {
    if (p.hold_s !== undefined && !(ok(p.hold_s) && p.hold_s >= 0 && p.hold_s <= 3600)) return { error: "hold_s must be 0 to 3600 seconds" };
    if (p.servo === undefined) continue;
    if (v.firmware !== "ardupilot") return { error: "servo actions in a mission (DO_SET_SERVO) are drafted for ArduPilot only; on PX4 a payload is released through its gripper/actuator setup" };
    const { channel, pwm } = p.servo ?? {};
    if (!(Number.isInteger(channel) && channel >= 1 && channel <= 16)) return { error: "servo channel must be 1 to 16" };
    if (!(Number.isInteger(pwm) && pwm >= 800 && pwm <= 2200)) return { error: "servo pwm must be 800 to 2200" };
  }
  const rows: MissionItem[] = [];
  for (const p of pts) {
    const wp = newWaypoint(0, p.lat, p.lon, wpAlt(p.alt), FRAME_RELATIVE);
    if (ok(p.hold_s) && p.hold_s > 0) wp.param1 = p.hold_s;
    rows.push(wp);
    if (!p.servo) continue;
    // ArduPilot runs the DO rows after a NAV row as soon as that NAV row starts
    // (AP_Mission), i.e. on the way to it. So the drop sits behind a second
    // waypoint at the same spot: that one starts only when the vehicle has
    // reached the drop point and held there, and completes at once.
    rows.push(newWaypoint(0, p.lat, p.lon, wpAlt(p.alt), FRAME_RELATIVE));
    rows.push({ seq: 0, frame: FRAME_MISSION, command: CMD_DO_SET_SERVO, autocontinue: true, param1: p.servo.channel, param2: p.servo.pwm, param3: 0, param4: 0, x: 0, y: 0, z: 0 });
  }
  if (rows.some((r) => r.command === CMD_DO_SET_SERVO)) warnings.push("dropDelay");
  const at = insertAt(base);
  const before = base.slice(0, at);
  const after = base.slice(at);
  let takeoff: MissionItem[] = [];
  const post: MissionItem[] = [];
  if (wantTakeoff && !hasTakeoff) {
    const t = takeoffRow(v, wpAlt(pts[0]?.alt), FRAME_RELATIVE);
    if (t) takeoff = [t];
    else if (v.family === "plane") warnings.push("noTakeoff");
  }
  if (wantRtl && !after.some((it) => ENDS.has(it.command)) && !before.slice(1).some((it) => ENDS.has(it.command))) post.push(rtlRow());
  // A new takeoff goes right after home, before any waypoints already there.
  const items = renumber([...spliceRows(spliceRows(base, at, 0, rows), 1, 0, takeoff), ...post]);
  return finish(items, takeoff.length + rows.length + post.length, replace, undefined, undefined, warnings, pc, anchor, source);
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
  base: string,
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
    for: pc.for!,
    base,
    summary: {
      waypoints: items.filter((it) => it.command === CMD.NAV_WAYPOINT).length - 1,
      distance_m: st ? Math.round(st.distance) : null,
      time_s: st ? Math.round(st.time.total) : null,
      max_alt_m: st ? Math.round(st.maxAlt) : null,
      max_from_home_m: st ? Math.round(st.maxFromHome) : null,
      photos: st ? st.photos : null,
      ...(servoRows(items).length ? { servo: servoRows(items) } : {}),
      survey: surveySummary,
    },
    warnings,
  };
}

/** DO_SET_SERVO rows and the waypoint (row number) whose arrival sets them off. */
function servoRows(items: MissionItem[]): { channel: number; pwm: number; after_wp: number }[] {
  const out: { channel: number; pwm: number; after_wp: number }[] = [];
  let last = 0;
  items.forEach((it, i) => {
    if (it.command === CMD.NAV_WAYPOINT && i > 0) last = i;
    if (it.command !== CMD_DO_SET_SERVO) return;
    // Behind a repeat of the drop point: name the drop point itself.
    const prev = items[last - 1];
    const repeat = prev && prev.command === CMD.NAV_WAYPOINT && last > 1 && prev.x === items[last].x && prev.y === items[last].y;
    out.push({ channel: it.param1, pwm: it.param2, after_wp: repeat ? last - 1 : last });
  });
  return out;
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}
