// How far along its mission a vehicle is, for the 3D map: what it has flown is
// drawn in the vehicle's orange, what is ahead in magenta, and the waypoint it
// is flying to stands out. Pure functions (tested); Map3D.tsx feeds them.
import type { Telemetry } from "./core";
import type { Vertex } from "./terrainProfile";

export interface MissionProgress {
  /** Distance along the route reached, metres. */
  d: number;
  /** Mission row it is flying to; null once it has left the mission or finished it. */
  next: number | null;
  /** Mission rows of the legs behind it that it was seen flying (a skipped leg isn't one). */
  flown: ReadonlySet<number>;
}

type Tel = Pick<Telemetry, "armed" | "mode" | "wp_current" | "lat" | "lon" | "has_position"> & Partial<Pick<Telemetry, "mission_state">>;
type Corner = Pick<Vertex, "seq" | "lat" | "lon" | "d">;

/** MISSION_CURRENT.mission_state: the mission is being flown. */
const MISSION_ACTIVE = 3;
/** MISSION_CURRENT.mission_state: every item of the mission was flown. */
const MISSION_COMPLETE = 5;
/** ArduPilot's mode for flying the landing part of a mission. */
const MISSION_LANDING = "AUTO_RTL";
const NONE: ReadonlySet<number> = new Set();

/**
 * The mission item `wp_dist` is the distance to, or null. The vehicle keeps
 * sending its place in the mission after leaving it, while the distance is
 * then to what it flies to now: home in Return, the point picked in Guided.
 * `missionMode` is the vehicle's mission mode; while neither that nor the
 * mission's state is known, the item is taken as sent.
 */
export function waypointFlown(t: Pick<Telemetry, "mode" | "wp_current"> & Partial<Pick<Telemetry, "mission_state">>, missionMode: string | null | undefined): number | null {
  if (!(t.wp_current > 0)) return null;
  // The mode decides where it is known: the state may be an old one on a slow link.
  const flying = missionMode ? t.mode === missionMode || t.mode === MISSION_LANDING : !t.mission_state || t.mission_state === MISSION_ACTIVE;
  return flying ? t.wp_current : null;
}

/** The leg's fraction nearest to a spot, 0 at `a` and 1 at `b`. */
function along(a: Corner, b: Corner, lat: number, lon: number): number {
  const k = Math.cos((a.lat * Math.PI) / 180);
  const [bx, by] = [(b.lon - a.lon) * k, b.lat - a.lat];
  const len = bx * bx + by * by;
  if (len === 0) return 0;
  return Math.min(1, Math.max(0, ((lon - a.lon) * k * bx + (lat - a.lat) * by) / len));
}

/** How close to a leg's far end (as a fraction of the leg, or metres) the trail must have come for it to count as flown. */
const NEAR_M = 150;

/** Whether the trail passes a corner. */
function passed(trail: readonly (readonly [number, number, ...unknown[]])[], c: Corner, legM: number): boolean {
  const near = Math.max(NEAR_M, legM * 0.1);
  const k = Math.cos((c.lat * Math.PI) / 180) * 111_320;
  return trail.some((p) => Math.hypot((p[0] - c.lat) * 111_320, (p[1] - c.lon) * k) <= near);
}

/**
 * One telemetry step. `prev` is null while there is nothing to show (on the
 * ground, or no mission started). `missionMode` is the vehicle's mission mode.
 * Returns `prev` itself when nothing changed worth a redraw.
 *
 * - Flying the mission: up to its place on the leg it is on.
 * - Left the mission in the air (Return, a pause mode): stays where it was.
 * - Disarmed: null, the whole route is ahead again.
 */
export function missionProgress(prev: MissionProgress | null, t: Tel | null, missionMode: string | null, route: readonly Corner[], trail: readonly (readonly [number, number, ...unknown[]])[]): MissionProgress | null {
  if (!t || !missionMode || !t.armed || route.length < 2) return null;
  const total = route[route.length - 1].d;
  const done = t.mission_state === MISSION_COMPLETE;
  if (t.mode !== missionMode && !(done && prev?.next)) {
    return prev && prev.next !== null ? { ...prev, next: null } : prev;
  }
  if (!done && t.wp_current <= 0) return prev;
  // A row that isn't a place (a camera trigger, a speed change) is on the way to the next place.
  const at = done ? -1 : route.findIndex((v, i) => i > 0 && v.seq >= t.wp_current);
  const over = at < 0;
  const end = over ? route.length : at;
  const flown = new Set(prev?.flown ?? NONE);
  // Seen flying to the corner before this one, or the trail shows it was there (the app opened mid-flight).
  for (let i = 1; i < end; i++) {
    const v = route[i];
    if (flown.has(v.seq)) continue;
    if ((prev?.next === v.seq && i === end - 1) || passed(trail, v, v.d - route[i - 1].d)) flown.add(v.seq);
  }
  // Jumped back (a repeated part, a restart): those legs are ahead again.
  for (const s of flown) if (!over && s >= route[at].seq) flown.delete(s);
  let d = total;
  if (!over) {
    const [a, b] = [route[at - 1], route[at]];
    d = a.d + (t.has_position ? along(a, b, t.lat, t.lon) : 0) * (b.d - a.d);
  }
  const next = over ? null : route[at].seq;
  if (prev && prev.next === next && prev.flown.size === flown.size && Math.abs(prev.d - d) < redrawStep(total)) return prev;
  return { d, next, flown };
}

/** The smallest move along the route worth drawing: a thousandth of it, at least 2 m. */
export function redrawStep(total: number): number {
  return Math.max(2, total / 1000);
}

export type LegState = "flown" | "skipped" | "ahead";

/** A piece of the route in one look: from `from` to `to` metres along it. */
export interface RoutePart {
  from: number;
  to: number;
  state: LegState;
}

/** The route cut into flown, skipped (behind, but not flown) and ahead, neighbours in the same look joined. */
export function routeParts(route: readonly Corner[], p: MissionProgress | null): RoutePart[] {
  const out: RoutePart[] = [];
  const add = (from: number, to: number, state: LegState) => {
    if (to <= from) return;
    const last = out[out.length - 1];
    if (last && last.state === state) last.to = to;
    else out.push({ from, to, state });
  };
  for (let i = 1; i < route.length; i++) {
    const [a, b] = [route[i - 1], route[i]];
    if (!p || a.d >= p.d) add(a.d, b.d, "ahead");
    else if (b.d <= p.d && b.seq !== p.next) add(a.d, b.d, p.flown.has(b.seq) ? "flown" : "skipped");
    else {
      add(a.d, p.d, "flown");
      add(p.d, b.d, "ahead");
    }
  }
  return out;
}

/** How a waypoint's marker looks. */
export type WpState = "ahead" | "next" | "flown" | "skipped";
export function wpState(v: Corner, p: MissionProgress | null): WpState {
  if (!p) return "ahead";
  if (v.seq === p.next) return "next";
  if (p.flown.has(v.seq)) return "flown";
  return v.d < p.d ? "skipped" : "ahead";
}
