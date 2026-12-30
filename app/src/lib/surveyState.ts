// The survey being edited in the Plan view: its shape on the map, the
// settings (kept between surveys), and putting its items into the mission.
// The survey stays editable after it is inserted: while its rows in the
// mission are untouched, "Update" replaces them in place.
import { useMemo } from "react";
import { create } from "zustand";
import type { MissionItem } from "./core";
import { CMD, divesUnder, ignoresAltitude, isNavWithPosition, isRoutePoint, renumber, spliceRows } from "./mission";
import { definePrefs } from "./prefs";
import { live, useApp } from "./store";
import { useGeo } from "./geofence";
import { distanceM } from "./geo";
import { cancelDraw } from "./mapDraw";
import {
  PLAN_VEHICLES,
  SURVEY_DEFAULTS,
  defaultShape,
  effectiveSettings,
  followOn,
  kindsFor,
  longestEdgeAngle,
  planProblem,
  splitBudget,
  planSurvey,
  sortiePlan,
  surveyItems,
  surveyVehicle,
  vehicleDefaults,
  type LatLon,
  type SurveyKind,
  type SurveyPlan,
  type SurveySettings,
  type SurveyShape,
  type SurveyVehicle,
} from "./survey";
import { homeItem, vehicleHome } from "./homeItem";
import { routeEnd } from "./landing";
import { FollowError, followTerrain, type Elevation, type FollowResult } from "./terrainFollow";
import { DEFAULT_MODEL, missionStats } from "./missionStats";
import type { Params } from "./paramNames";

export const useSurveyPrefs = definePrefs<SurveySettings & { planFor: string }>("survey", { ...SURVEY_DEFAULTS, planFor: "ap-copter" });

export interface Block {
  /** Index of the first row the survey wrote, and those rows as written. */
  start: number;
  rows: string;
}

interface SurveyState {
  shape: SurveyShape | null;
  /** Rows this survey put into the mission (for Update). */
  block: Block | null;
  /** The flight shown and inserted when the survey is split by battery (0-based). */
  sortie: number;
  /** A terrain-following insert is reading elevations. */
  busy: boolean;
  /** The Plan map's centre and a size that fits its view, m (for new shapes). */
  view: (() => { center: LatLon; size: number }) | null;
  set: (p: Partial<Omit<SurveyState, "set">>) => void;
}

export const useSurvey = create<SurveyState>()((set) => ({
  shape: null,
  block: null,
  sortie: 0,
  busy: false,
  view: null,
  set: (p) => set(p),
}));

/** The vehicle the survey is for: the connected one, else the one picked in the panel. Null: none we can plan for. */
export function currentVehicle(): { v: SurveyVehicle | null; connected: boolean } {
  const s = useApp.getState();
  if (s.vehicleSeen && s.profile) return { v: surveyVehicle(s.profile.kind), connected: true };
  if (s.vehicleSeen) return { v: null, connected: true };
  const id = useSurveyPrefs.getState().planFor;
  return { v: (PLAN_VEHICLES.find((p) => p.id === id) ?? PLAN_VEHICLES[0]).v, connected: false };
}

/** What a plan's heights and times are worked out for, as the telemetry names it. */
export interface PlanVehicle {
  firmware: string | null | undefined;
  class: string | null | undefined;
  vtol: boolean;
  params: Params;
}

/** ArduPlane's own RTL altitude, m: without a parameter the way home would be read as "at the height it has". */
const PLANE_DEFAULTS: Params = { RTL_ALTITUDE: { value: 100 } };

/** What planVehicle reads of the app's state: the vehicle and its parameters. */
export interface FlownBy {
  vehicleSeen: boolean;
  params: Params;
  t: { firmware?: string | null; class?: string | null } | null | undefined;
  profile: { kind: { vtol: string } } | null | undefined;
}

/** The connected vehicle with its parameters; with none, the one picked to plan for with its autopilot's defaults. */
export function planVehicle(s: FlownBy = useApp.getState()): PlanVehicle {
  if (s.vehicleSeen) return { firmware: s.t?.firmware, class: s.t?.class, vtol: s.profile?.kind.vtol === "yes", params: s.params };
  const id = useSurveyPrefs.getState().planFor;
  const { firmware, family, vtol } = (PLAN_VEHICLES.find((p) => p.id === id) ?? PLAN_VEHICLES[0]).v;
  const cls = family === "multirotor" ? "copter" : family === "ground" ? "rover" : "plane";
  return { firmware, class: cls, vtol: vtol === true, params: firmware === "ardupilot" && cls === "plane" ? PLANE_DEFAULTS : {} };
}

/** planVehicle for a component: a new one when the vehicle, its parameters or the pick changes. */
export function usePlanVehicle(): PlanVehicle {
  const planFor = useSurveyPrefs((p) => p.planFor);
  const vehicleSeen = useApp((s) => s.vehicleSeen);
  const params = useApp((s) => s.params);
  const firmware = useApp((s) => s.t?.firmware);
  const cls = useApp((s) => s.t?.class);
  const profile = useApp((s) => s.profile);
  return useMemo(() => planVehicle(), [planFor, vehicleSeen, params, firmware, cls, profile]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Whether a plan's heights are shown and counted: not for a rover or boat, connected or picked to plan for. */
export function useSurfaceVehicle(): boolean {
  const v = usePlanVehicle();
  return ignoresAltitude(v.firmware, v.class);
}

/** Whether the plan is for the connected submarine: it has heights, but no ground to stay clear of (divesUnder). */
export function useDives(): boolean {
  const v = usePlanVehicle();
  return divesUnder(v.firmware, v.class);
}

/** Start a survey; `pts` is a polygon (grid), a line (corridor), or a structure's middle and a point on its edge. */
/** `holes`: no-fly zones in the area, as an imported polygon has them. */
export function startSurvey(kind: SurveyKind, pts?: LatLon[], holes?: LatLon[][]) {
  cancelDraw();
  const st = useSurvey.getState();
  const view = st.view?.() ?? { center: posOrHome(), size: 300 };
  const shape = defaultShape(kind, view.center, Math.max(40, Math.min(1500, view.size * 0.5)));
  if (kind === "structure" && pts && pts.length >= 2) {
    const [c, e] = pts;
    shape.center = c;
    shape.radius = Math.max(1, Math.round(distanceM(c.lat, c.lon, e.lat, e.lon)));
  } else if (pts && pts.length >= (kind === "grid" ? 3 : 2)) {
    shape.pts = pts;
    if (holes?.length) shape.holes = holes;
  }
  if (kind === "grid") useSurveyPrefs.getState().set({ angle: longestEdgeAngle(shape.pts) });
  st.set({ shape, block: null, sortie: 0 });
}

// ------------------------------------------------------------------ rings (areas and no-fly zones)

/** A polygon of the survey: 0 the first area, 1.. more areas, -1.. no-fly zones (-1 is the first). */
export type RingRef = number;

export interface Ring {
  ref: RingRef;
  pts: LatLon[];
  hole: boolean;
}

/** Every editable ring of a survey: its area (a corridor's line), more areas (grids only), then no-fly zones. */
export function ringsOf(sh: SurveyShape): Ring[] {
  const out: Ring[] = [];
  if (sh.kind !== "structure") out.push({ ref: 0, pts: sh.pts, hole: false });
  if (sh.kind === "grid") (sh.areas ?? []).forEach((pts, i) => out.push({ ref: i + 1, pts, hole: false }));
  if (sh.kind !== "structure") (sh.holes ?? []).forEach((pts, i) => out.push({ ref: -1 - i, pts, hole: true }));
  return out;
}

export function ringPts(sh: SurveyShape, ref: RingRef): LatLon[] {
  if (ref === 0) return sh.pts;
  if (ref > 0) return sh.areas?.[ref - 1] ?? [];
  return sh.holes?.[-1 - ref] ?? [];
}

export function withRing(sh: SurveyShape, ref: RingRef, pts: LatLon[]): SurveyShape {
  if (ref === 0) return { ...sh, pts };
  if (ref > 0) return { ...sh, areas: (sh.areas ?? []).map((a, i) => (i === ref - 1 ? pts : a)) };
  return { ...sh, holes: (sh.holes ?? []).map((a, i) => (i === -1 - ref ? pts : a)) };
}

/** Fewest corners a ring may have: a corridor line 2, every polygon 3. */
export function minPoints(sh: SurveyShape, ref: RingRef): number {
  return ref === 0 && sh.kind === "corridor" ? 2 : 3;
}

/** Add an area or a no-fly zone: a square in the middle of the view (or beside the survey). */
export function addRing(hole: boolean, pts?: LatLon[]) {
  const st = useSurvey.getState();
  const sh = st.shape;
  if (!sh || sh.kind === "structure") return;
  let poly = pts;
  if (!poly) {
    const view = st.view?.() ?? { center: centreOf(sh), size: 300 };
    const size = Math.max(20, Math.min(600, view.size * (hole ? 0.12 : 0.3)));
    if (hole) poly = defaultShape("grid", centreOf(sh), size).pts;
    else {
      // A new area goes just east of the ones there are, the same height as their bounding box.
      const all = [sh.pts, ...(sh.areas ?? [])].flat();
      const north = Math.max(...all.map((p) => p.lat));
      const south = Math.min(...all.map((p) => p.lat));
      const east = Math.max(...all.map((p) => p.lon));
      const k = Math.cos((((north + south) / 2) * Math.PI) / 180);
      const dLon = (m: number) => (m / (6371000 * k)) * (180 / Math.PI);
      const w = dLon(size);
      const gap = dLon(size * 0.25);
      poly = [
        { lat: north, lon: east + gap },
        { lat: north, lon: east + gap + w },
        { lat: south, lon: east + gap + w },
        { lat: south, lon: east + gap },
      ];
    }
  }
  if (hole) st.set({ shape: { ...sh, holes: [...(sh.holes ?? []), poly] } });
  else if (sh.kind === "grid") st.set({ shape: { ...sh, areas: [...(sh.areas ?? []), poly] } });
}

export function removeRing(ref: RingRef) {
  const st = useSurvey.getState();
  const sh = st.shape;
  if (!sh || ref === 0) return;
  if (ref > 0) st.set({ shape: { ...sh, areas: (sh.areas ?? []).filter((_, i) => i !== ref - 1) } });
  else st.set({ shape: { ...sh, holes: (sh.holes ?? []).filter((_, i) => i !== -1 - ref) } });
}

/** Switch the shape's kind, keeping its place on the map. */
export function changeKind(kind: SurveyKind) {
  const st = useSurvey.getState();
  if (!st.shape || st.shape.kind === kind) return;
  const view = st.view?.() ?? { center: st.shape.center, size: 300 };
  const c = centreOf(st.shape);
  const next = defaultShape(kind, c, Math.max(40, Math.min(1500, view.size * 0.5)));
  if (st.shape.kind !== "structure" && kind !== "structure" && st.shape.pts.length >= (kind === "grid" ? 3 : 2)) next.pts = st.shape.pts;
  // No-fly zones stay with grids and corridors; extra areas only make sense on a grid.
  if (kind !== "structure" && st.shape.holes?.length) next.holes = st.shape.holes;
  if (kind === "grid" && st.shape.areas?.length) next.areas = st.shape.areas;
  st.set({ shape: next, sortie: 0 });
}

/** Apply the per-vehicle defaults (speed, turnaround) when the vehicle changes. */
export function applyVehicleDefaults(v: SurveyVehicle) {
  useSurveyPrefs.getState().set(vehicleDefaults(v));
  const st = useSurvey.getState();
  if (st.shape && !kindsFor(v).includes(st.shape.kind)) changeKind("grid");
}

export function cancelSurvey() {
  useSurvey.getState().set({ shape: null, block: null, sortie: 0 });
}

/**
 * Where every flight of the survey starts and ends: the plan's home row, else
 * the vehicle's home, else where the vehicle is before it. Pass null for
 * `from` to get only a real home (terrain following measures from it).
 */
export function homeOf(mission: MissionItem[], from: LatLon | null): LatLon | null {
  const h = mission[0];
  if (h && (h.x !== 0 || h.y !== 0)) return { lat: h.x, lon: h.y };
  const v = vehicleHome();
  if (v) return { lat: v.lat, lon: v.lon };
  return from;
}

/**
 * Where the vehicle goes after a survey inserted at `at`: the next waypoint
 * (or positioned landing), home for a return (one already there or one the
 * survey adds), else nowhere (the mission ends there). Commands without a
 * position in between are skipped.
 */
export function exitPoint(rest: MissionItem[], at: number, home: LatLon | null, rtlAdded: boolean): LatLon | null {
  const next = rest.slice(at).find((it) => ENDS.has(it.command) || isRoutePoint(it));
  if (next && next.command !== CMD.NAV_RETURN_TO_LAUNCH && isRoutePoint(next) && (next.x !== 0 || next.y !== 0)) return { lat: next.x, lon: next.y };
  if (next || rtlAdded) return home;
  return null;
}

/** The plan the card and maps show: from where the vehicle is before the survey, with home for a split. */
export function previewPlan(mission: MissionItem[], shape: SurveyShape, s0: SurveySettings, block: Block | null, sel: number[], v: SurveyVehicle | null = currentVehicle().v): { plan: SurveyPlan; from: LatLon | null } {
  const s = effectiveSettings(s0, shape.kind, v);
  const { at, remove } = insertion(mission, block, sel);
  const rest = [...mission.slice(0, at), ...mission.slice(at + remove)];
  const from = startPoint(rest, at);
  const home = homeOf(rest, from);
  // As placeSurvey: a return goes in when takeoff/return is on and the mission has no end yet.
  const rtl = s.takeoffReturn && !rest.slice(at).some((it) => ENDS.has(it.command)) && !rest.slice(1, at).some((it) => ENDS.has(it.command));
  return { plan: planSurvey(shape, s, from, home, exitPoint(rest, at, home, rtl)), from };
}

// Fence and rally editing take over the map: put the survey away.
useGeo.subscribe((g, prev) => {
  if (g.layer !== prev.layer && g.layer !== "mission") cancelSurvey();
});

/** Where the vehicle is before the survey: the last positioned row before `at`, else home. */
export function startPoint(mission: MissionItem[], at: number): LatLon | null {
  for (let i = Math.min(at, mission.length) - 1; i >= 0; i--) if (isRoutePoint(mission[i]) || (i === 0 && mission[0].x !== 0)) return { lat: mission[i].x, lon: mission[i].y };
  const t = live.t;
  if (t?.has_home) return { lat: t.home_lat, lon: t.home_lon };
  return null;
}

const TAKEOFFS = new Set<number>([CMD.NAV_TAKEOFF, 84]);
const ENDS = new Set<number>([CMD.NAV_RETURN_TO_LAUNCH, CMD.NAV_LAND, 85]);

/** The last answer: asked several times for every step of a corner being dragged, with thousands of rows. */
let checkedBlock: { mission: MissionItem[]; block: Block; n: number } | null = null;
/** How many rows the survey wrote, 0 when they are no longer in the mission as written. */
function stillThere(mission: MissionItem[], block: Block): number {
  if (checkedBlock?.mission !== mission || checkedBlock.block !== block) {
    const n = (JSON.parse(block.rows) as unknown[]).length;
    const now = mission.slice(block.start, block.start + n);
    checkedBlock = { mission, block, n: now.length === n && JSON.stringify(now.map(strip)) === block.rows ? n : 0 };
  }
  return checkedBlock.n;
}

/** Where the survey's rows go and whether they replace the previous insert. */
export function insertion(mission: MissionItem[], block: Block | null, sel: number[]): { at: number; remove: number } {
  const n = block ? stillThere(mission, block) : 0;
  if (block && n) return { at: block.start, remove: n };
  // After the selection; else before a closing return or landing; else at the end.
  if (sel.length) return { at: Math.max(1, Math.max(...sel) + 1), remove: 0 };
  return { at: routeEnd(mission), remove: 0 };
}

/** The survey's items placed in the mission. Returns the new mission and the new block. */
export function placeSurvey(
  mission: MissionItem[],
  shape: SurveyShape,
  s: SurveySettings,
  v: SurveyVehicle,
  block: Block | null,
  sel: number[],
  sortie = 0,
): { mission: MissionItem[]; block: Block; plan: SurveyPlan; from: LatLon | null; home: LatLon | null; datum: LatLon | null; follow: boolean; problem: ReturnType<typeof planProblem>; sortie: number } {
  const base = mission.length ? mission : [homeItem()];
  const { at, remove } = insertion(base, block, sel);
  const rest = [...base.slice(0, at), ...base.slice(at + remove)];
  const from0 = startPoint(rest, at);
  const home = homeOf(rest, from0);
  // Terrain following measures every height from the real home, never a waypoint standing in for it.
  const datum = homeOf(rest, null);
  const follow = followOn(s, shape.kind, v);
  // Rovers and boats have no return to budget a flight around: no battery split for them.
  s = effectiveSettings(s, shape.kind, v);
  const before = rest.slice(0, at);
  const after = rest.slice(at);
  const takeoff = s.takeoffReturn && !rest.some((it) => TAKEOFFS.has(it.command));
  const rtl = s.takeoffReturn && v.family !== "ground" && !after.some((it) => ENDS.has(it.command)) && !before.some((it, i) => i > 0 && ENDS.has(it.command));
  const whole = planSurvey(shape, s, from0, home, exitPoint(rest, at, home, rtl));
  // Every flight of a split survey replays the mission before it, so each one starts where that leaves the vehicle.
  const k = whole.sorties ? Math.min(sortie, whole.sorties.length - 1) : 0;
  const plan = sortiePlan(whole, k);
  const problem = planProblem(whole);
  const from = from0;
  let items = surveyItems(plan, s, v, { takeoff, rtl });
  // After waypoints the takeoff would come mid-route: it goes first, right after home.
  const tk = takeoff && at > 0 && before.slice(1).some((it) => it.command >= 16 && it.command <= 95 && isNavWithPosition(it)) ? items.findIndex((it) => TAKEOFFS.has(it.command)) : -1;
  if (tk >= 0) {
    const row = items[tk];
    items = items.filter((_, i) => i !== tk);
    const next = spliceRows(spliceRows(base, at, remove, items), 1, 0, [row]);
    return { mission: next, block: { start: at + 1, rows: JSON.stringify(next.slice(at + 1, at + 1 + items.length).map(strip)) }, plan: whole, from, home, datum, follow, problem, sortie: k };
  }
  const next = spliceRows(base, at, remove, items);
  return { mission: next, block: { start: at, rows: JSON.stringify(next.slice(at, at + items.length).map(strip)) }, plan: whole, from, home, datum, follow, problem, sortie: k };
}

/** The placed survey with terrain following applied to its rows (when the settings ask for it). */
export async function followPlaced(
  r: ReturnType<typeof placeSurvey>,
  s: SurveySettings,
  elev: Elevation,
): Promise<{ mission: MissionItem[]; block: Block; follow: FollowResult | null }> {
  const count = (JSON.parse(r.block.rows) as unknown[]).length;
  const f = r.follow && s.terrainFollow ? await followTerrain(r.mission, { start: r.block.start, count }, r.from, r.datum, elev, { tolerance: s.followTolerance, step: s.followStep }) : null;
  const mission = f ? f.items : r.mission;
  checkFlightTime(r, s, mission, count);
  return { mission, block: f ? surveyBlock(f.items, r.block.start, f.count) : r.block, follow: f };
}

/**
 * One flight per battery: the flights were sized on the survey alone, flat. The
 * written mission also flies the rows before and after it (waypoints, holds)
 * and, with terrain following, the climbs over the ground: time the whole
 * mission and refuse it when that pushes the flight past the battery.
 */
function checkFlightTime(r: ReturnType<typeof placeSurvey>, s: SurveySettings, mission: MissionItem[], count: number) {
  const so = r.plan.sorties?.[r.sortie] ?? r.plan.single;
  if (!so) return;
  const model = { ...DEFAULT_MODEL, cruise: r.plan.stats.speed, up: s.climbRate, down: s.sinkRate };
  // The same flight on its own (home, the survey's rows, a return), as it was sized.
  const rows = r.mission.slice(r.block.start, r.block.start + count);
  const alone = renumber([r.mission[0], ...rows, ...(rows.some((it) => ENDS.has(it.command)) ? [] : [{ ...r.mission[0], command: CMD.NAV_RETURN_TO_LAUNCH, x: 0, y: 0, z: 0 }])]);
  const all = missionStats(mission, model);
  const own = missionStats(alone, model);
  if (!all || !own) return;
  const time = so.time + Math.max(0, all.time.total - own.time.total);
  if (time > splitBudget(s) + 1) {
    const e = new FollowError("tooLong");
    e.minutes = time / 60;
    throw e;
  }
}

/**
 * Insert (or update) the survey in the store's mission: the flight picked in
 * the card when it is split. With terrain following the ground is read
 * first; the mission only changes once every height is known.
 */
export async function commitSurvey(sel: number[], elev: Elevation): Promise<{ ok: boolean; count: number; follow?: FollowResult | null; error?: unknown }> {
  const st = useSurvey.getState();
  const { v } = currentVehicle();
  if (!st.shape || !v || st.busy) return { ok: false, count: 0 };
  const app = useApp.getState();
  const prefs = useSurveyPrefs.getState();
  const shape = st.shape;
  const sortie = st.sortie;
  const r = placeSurvey(app.mission, shape, prefs, v, st.block, sel, sortie);
  // A way blocked by a no-fly zone or a battery too short to split: never written.
  if (r.problem) return { ok: false, count: 0, error: r.problem };
  st.set({ busy: true });
  try {
    const f = await followPlaced(r, prefs, elev);
    // Something else changed the mission, the survey, its settings or the picked flight while the ground was read: don't write over it.
    const now = useSurvey.getState();
    if (useApp.getState().mission !== app.mission || now.shape !== shape || now.sortie !== sortie || useSurveyPrefs.getState() !== prefs) return { ok: false, count: 0 };
    const count = (JSON.parse(f.block.rows) as unknown[]).length;
    useApp.getState().set({ mission: f.mission, missionDirty: true, selectedWp: null });
    st.set({ block: f.block });
    return { ok: true, count, follow: f.follow };
  } catch (error) {
    return { ok: false, count: 0, error };
  } finally {
    useSurvey.getState().set({ busy: false });
  }
}

/** Every flight of the survey as its own whole mission (home, takeoff, survey, return), for saving. */
export async function sortieMissions(elev: Elevation): Promise<MissionItem[][]> {
  const st = useSurvey.getState();
  const { v } = currentVehicle();
  if (!st.shape || !v) return [];
  // Each saved flight is a whole mission: takeoff and return always, whatever the switch says for inserting.
  const prefs = { ...useSurveyPrefs.getState(), takeoffReturn: true };
  const app = useApp.getState();
  const homeRow = app.mission[0] ?? homeItem();
  const first = placeSurvey([homeRow], st.shape, prefs, v, null, [], 0);
  // Refused like Insert: a way blocked by a no-fly zone, or a battery too short.
  if (first.problem) throw first.problem;
  const n = first.plan.sorties?.length ?? 1;
  const out: MissionItem[][] = [];
  for (let k = 0; k < n; k++) {
    const r = k === 0 ? first : placeSurvey([homeRow], st.shape, prefs, v, null, [], k);
    out.push((await followPlaced(r, prefs, elev)).mission);
  }
  return out;
}

/** The Update block for `count` survey rows starting at `start` (rows placed by other code, e.g. the assistant). */
export function surveyBlock(mission: MissionItem[], start: number, count: number): Block {
  return { start, rows: JSON.stringify(mission.slice(start, start + count).map(strip)) };
}

/** Compare rows by what the vehicle gets, not by sequence numbers. */
function strip(it: MissionItem) {
  return [it.command, it.frame, it.param1, it.param2, it.param3, it.param4, it.x, it.y, it.z];
}

function centreOf(sh: SurveyShape): LatLon {
  if (sh.kind === "structure" || !sh.pts.length) return sh.center;
  let lat = 0;
  let lon = 0;
  for (const p of sh.pts) {
    lat += p.lat;
    lon += p.lon;
  }
  return { lat: lat / sh.pts.length, lon: lon / sh.pts.length };
}

function posOrHome(): LatLon {
  const t = live.t;
  if (t?.has_home) return { lat: t.home_lat, lon: t.home_lon };
  if (t?.has_position) return { lat: t.lat, lon: t.lon };
  return { lat: 59.9118, lon: 10.7509 };
}


/** What the maps draw for the survey's flight: each flight's path (the picked one first-class), the way in, and where each flight starts. */
export interface SurveyLines {
  paths: { pts: LatLon[]; current: boolean }[];
  approach: LatLon[];
  /** The way on round no-fly zones after the picked flight, home or to the next waypoint ([] when it is a straight line). */
  back: LatLon[];
  /** Where each flight of a split survey starts surveying (swap and resume points), numbered from 1. */
  starts: { at: LatLon; n: number; current: boolean }[];
}

function passLine(passes: SurveyPlan["passes"]): LatLon[] {
  const out: LatLon[] = [];
  passes.forEach((p, i) => {
    if (i > 0) out.push(...(p.via ?? []));
    if (p.leadIn) out.push(p.leadIn);
    out.push(...p.pts);
    if (p.leadOut) out.push(p.leadOut);
  });
  return out;
}

export function surveyLines(plan: SurveyPlan, from: LatLon | null, home: LatLon | null, sortie: number): SurveyLines {
  const so = plan.sorties;
  if (!so) {
    const first = plan.passes[0];
    const path = passLine(plan.passes);
    const to = plan.exit ?? home;
    const back = to && plan.back?.length && path.length ? [path[path.length - 1], ...plan.back, to] : [];
    return { paths: [{ pts: path, current: true }], approach: from && first ? [from, ...(first.via ?? []), path[0]] : [], back, starts: [] };
  }
  const k = Math.min(sortie, so.length - 1);
  const start = from;
  const first = so[k].passes[0];
  const cur = passLine(so[k].passes);
  return {
    paths: so.map((x, i) => ({ pts: i === k ? cur : passLine(x.passes), current: i === k })),
    approach: start && first ? [start, ...(first.via ?? []), cur[0]] : [],
    back: (plan.exit ?? home) && so[k].back.length && cur.length ? [cur[cur.length - 1], ...so[k].back, (plan.exit ?? home)!] : [],
    starts: so.map((x, i) => ({ at: x.start, n: i + 1, current: i === k })),
  };
}

/** Lines for the survey being edited, as the maps show it. */
export function currentLines(): { shape: SurveyShape; lines: SurveyLines } | null {
  const st = useSurvey.getState();
  if (!st.shape) return null;
  const mission = useApp.getState().mission;
  const { plan, from } = previewPlan(mission, st.shape, useSurveyPrefs.getState(), st.block, []);
  return { shape: st.shape, lines: surveyLines(plan, from, homeOf(mission, from), st.sortie) };
}
