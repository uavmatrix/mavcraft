// The survey being edited in the Plan view: its shape on the map, the
// settings (kept between surveys), and putting its items into the mission.
// The survey stays editable after it is inserted: while its rows in the
// mission are untouched, "Update" replaces them in place.
import { create } from "zustand";
import type { MissionItem } from "./core";
import { CMD, isNavWithPosition, renumber } from "./mission";
import { definePrefs } from "./prefs";
import { live, useApp } from "./store";
import { useGeo } from "./geofence";
import {
  PLAN_VEHICLES,
  SURVEY_DEFAULTS,
  defaultShape,
  kindsFor,
  longestEdgeAngle,
  planSurvey,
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
  /** The Plan map's centre and a size that fits its view, m (for new shapes). */
  view: (() => { center: LatLon; size: number }) | null;
  set: (p: Partial<Omit<SurveyState, "set">>) => void;
}

export const useSurvey = create<SurveyState>()((set) => ({
  shape: null,
  block: null,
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

/** Start a survey; `pts` is an imported polygon (grid) or line (corridor). */
export function startSurvey(kind: SurveyKind, pts?: LatLon[]) {
  const st = useSurvey.getState();
  const view = st.view?.() ?? { center: posOrHome(), size: 300 };
  const shape = defaultShape(kind, view.center, Math.max(40, Math.min(1500, view.size * 0.5)));
  if (pts && pts.length >= (kind === "grid" ? 3 : 2)) shape.pts = pts;
  if (kind === "grid") useSurveyPrefs.getState().set({ angle: longestEdgeAngle(shape.pts) });
  st.set({ shape, block: null });
}

/** Switch the shape's kind, keeping its place on the map. */
export function changeKind(kind: SurveyKind) {
  const st = useSurvey.getState();
  if (!st.shape || st.shape.kind === kind) return;
  const view = st.view?.() ?? { center: st.shape.center, size: 300 };
  const c = kind === "structure" ? centreOf(st.shape) : view.center;
  const next = defaultShape(kind, c, Math.max(40, Math.min(1500, view.size * 0.5)));
  if (st.shape.kind !== "structure" && kind !== "structure" && st.shape.pts.length >= (kind === "grid" ? 3 : 2)) next.pts = st.shape.pts;
  st.set({ shape: next });
}

/** Apply the per-vehicle defaults (speed, turnaround) when the vehicle changes. */
export function applyVehicleDefaults(v: SurveyVehicle) {
  useSurveyPrefs.getState().set(vehicleDefaults(v));
  const st = useSurvey.getState();
  if (st.shape && !kindsFor(v).includes(st.shape.kind)) changeKind("grid");
}

export function cancelSurvey() {
  useSurvey.getState().set({ shape: null, block: null });
}

// Fence and rally editing take over the map: put the survey away.
useGeo.subscribe((g, prev) => {
  if (g.layer !== prev.layer && g.layer !== "mission") cancelSurvey();
});

/** Where the vehicle is before the survey: the last positioned row before `at`, else home. */
export function startPoint(mission: MissionItem[], at: number): LatLon | null {
  for (let i = Math.min(at, mission.length) - 1; i >= 0; i--) if (isNavWithPosition(mission[i]) || (i === 0 && mission[0].x !== 0)) return { lat: mission[i].x, lon: mission[i].y };
  const t = live.t;
  if (t?.has_home) return { lat: t.home_lat, lon: t.home_lon };
  return null;
}

const TAKEOFFS = new Set<number>([CMD.NAV_TAKEOFF, 84]);
const ENDS = new Set<number>([CMD.NAV_RETURN_TO_LAUNCH, CMD.NAV_LAND, 85]);

/** Where the survey's rows go and whether they replace the previous insert. */
export function insertion(mission: MissionItem[], block: Block | null, sel: number[]): { at: number; remove: number } {
  if (block) {
    const n = (JSON.parse(block.rows) as unknown[]).length;
    const now = mission.slice(block.start, block.start + n);
    if (now.length === n && JSON.stringify(now.map(strip)) === block.rows) return { at: block.start, remove: n };
  }
  // After the selection; else before a closing RTL/land; else at the end.
  if (sel.length) return { at: Math.max(1, Math.max(...sel) + 1), remove: 0 };
  let at = mission.length;
  while (at > 1 && ENDS.has(mission[at - 1].command)) at--;
  return { at: Math.max(1, at), remove: 0 };
}

/** The survey's items placed in the mission. Returns the new mission and the new block. */
export function placeSurvey(
  mission: MissionItem[],
  shape: SurveyShape,
  s: SurveySettings,
  v: SurveyVehicle,
  block: Block | null,
  sel: number[],
): { mission: MissionItem[]; block: Block; plan: SurveyPlan } {
  const base = mission.length ? mission : [homeItem()];
  const { at, remove } = insertion(base, block, sel);
  const rest = [...base.slice(0, at), ...base.slice(at + remove)];
  const from = startPoint(rest, at);
  const plan = planSurvey(shape, s, from);
  const before = rest.slice(0, at);
  const after = rest.slice(at);
  const takeoff = s.takeoffReturn && !rest.some((it) => TAKEOFFS.has(it.command));
  const rtl = s.takeoffReturn && v.family !== "ground" && !after.some((it) => ENDS.has(it.command)) && !before.some((it, i) => i > 0 && ENDS.has(it.command));
  let items = surveyItems(plan, s, v, { takeoff, rtl });
  // After waypoints the takeoff would come mid-route: it goes first, right after home.
  const tk = takeoff && at > 0 && before.slice(1).some((it) => it.command >= 16 && it.command <= 95 && isNavWithPosition(it)) ? items.findIndex((it) => TAKEOFFS.has(it.command)) : -1;
  if (tk >= 0) {
    const row = items[tk];
    items = items.filter((_, i) => i !== tk);
    const next = renumber([before[0], row, ...before.slice(1), ...items, ...after]);
    return { mission: next, block: { start: at + 1, rows: JSON.stringify(next.slice(at + 1, at + 1 + items.length).map(strip)) }, plan };
  }
  const next = renumber([...before, ...items, ...after]);
  return { mission: next, block: { start: at, rows: JSON.stringify(next.slice(at, at + items.length).map(strip)) }, plan };
}

/** Insert (or update) the survey in the store's mission. */
export function commitSurvey(sel: number[]): { ok: boolean; count: number } {
  const st = useSurvey.getState();
  const { v } = currentVehicle();
  if (!st.shape || !v) return { ok: false, count: 0 };
  const app = useApp.getState();
  const prefs = useSurveyPrefs.getState();
  const r = placeSurvey(app.mission, st.shape, prefs, v, st.block, sel);
  const count = (JSON.parse(r.block.rows) as unknown[]).length;
  app.set({ mission: r.mission, missionDirty: true, selectedWp: null });
  st.set({ block: r.block });
  return { ok: true, count };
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

function homeItem(): MissionItem {
  const t = live.t;
  return {
    seq: 0,
    frame: 0,
    command: CMD.NAV_WAYPOINT,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    x: t?.has_home ? t.home_lat : (t?.lat ?? 0),
    y: t?.has_home ? t.home_lon : (t?.lon ?? 0),
    z: 0,
  };
}
