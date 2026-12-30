// Planner defaults for new waypoints (Mission Planner's planner options):
// spline or straight, hold time, acceptance radius, and "verify height",
// which keeps a relative-altitude waypoint at the same height above the
// ground as home by adding the terrain difference.
import type { MissionItem } from "./core";
import { CMD, divesUnder, ignoresAltitude } from "./mission";
import { groundElevation } from "./offline";
import { definePrefs } from "./prefs";
import { useApp } from "./store";

export interface PlannerPrefs {
  /** New waypoints are spline waypoints (ArduCopter, Rover). */
  spline: boolean;
  /** Hold at each new waypoint, s. */
  holdS: number;
  /** Acceptance radius for new waypoints, m (0 = the vehicle's default, e.g. WPNAV_RADIUS). */
  acceptRadius: number;
  /** Add the terrain height difference to home to new relative-altitude waypoints. */
  verifyHeight: boolean;
}

export const PLANNER_DEFAULTS: PlannerPrefs = { spline: false, holdS: 0, acceptRadius: 0, verifyHeight: false };

export const usePlanner = definePrefs<PlannerPrefs>("planner", PLANNER_DEFAULTS);

const FRAME_RELATIVE = 3;
const FRAME_RELATIVE_INT = 6;

/**
 * A plain new waypoint with the planner defaults applied. INAV has no spline
 * waypoints and no acceptance radius per waypoint (one nav_wp_radius for
 * all); a hold there is its own item, HOLD_TIME (LOITER_TIME), in whole
 * seconds.
 */
export function withPlannerDefaults(it: MissionItem, p: PlannerPrefs = usePlanner.getState(), firmware: string | null = useApp.getState().t?.firmware ?? null): MissionItem {
  if (it.command !== CMD.NAV_WAYPOINT) return it;
  if (firmware === "inav") {
    const hold = Math.round(p.holdS);
    return hold > 0 ? { ...it, command: CMD.NAV_LOITER_TIME, param1: hold, param2: 0 } : { ...it, param1: 0, param2: 0 };
  }
  if (p.spline) return { ...it, command: 82, param1: p.holdS, param2: 0 };
  return { ...it, param1: p.holdS, param2: p.acceptRadius };
}

/** Where home is for a plan: the plan's home item, else the vehicle's home. */
export function planHome(items: MissionItem[]): { lat: number; lon: number } | null {
  const h = items[0];
  if (h && (h.x !== 0 || h.y !== 0)) return { lat: h.x, lon: h.y };
  const t = useApp.getState().t;
  return t?.has_home ? { lat: t.home_lat, lon: t.home_lon } : null;
}

/** The altitude for a relative waypoint at `lat,lon` so it keeps `alt` above the ground there; null if unknown. */
export async function terrainAdjusted(alt: number, lat: number, lon: number, home: { lat: number; lon: number }): Promise<number | null> {
  const [g, h] = await Promise.all([groundElevation(lat, lon), groundElevation(home.lat, home.lon)]);
  if (g === null || h === null || !isFinite(g) || !isFinite(h)) return null;
  return Math.round((alt + (g - h)) * 10) / 10;
}

/** Heights being looked up, by the row as it was added: how much each was raised once done (0 when left alone). */
const pending = new Map<string, Promise<number>>();
const rowKey = (m: MissionItem) => `${m.x},${m.y},${m.z},${m.frame}`;

/**
 * After adding item `seq`: with verify height on, raise or lower it by the terrain. Skips if the user changed it meanwhile.
 * `like`: the row its height was copied from. That height already fits the ground there, so only the difference
 * from that row counts; without one, the difference from home. When that row's own height is still being looked
 * up, what it is raised by is added here too.
 */
export async function verifyHeight(seq: number, like: number | null = null) {
  if (!usePlanner.getState().verifyHeight) return;
  const s = useApp.getState();
  // A rover or boat drives on the ground or water: its waypoints keep altitude 0.
  if (ignoresAltitude(s.t?.firmware, s.t?.class)) return;
  // A submarine's altitude is its depth: the ground under the water isn't known.
  if (divesUnder(s.t?.firmware, s.t?.class)) return;
  const it = s.mission[seq];
  if (!it || (it.frame !== FRAME_RELATIVE && it.frame !== FRAME_RELATIVE_INT) || (it.x === 0 && it.y === 0)) return;
  const from = like === null ? null : s.mission[like];
  const home = from ? { lat: from.x, lon: from.y } : planHome(s.mission);
  if (!home) return;
  const key = rowKey(it);
  const job = raise(seq, it, home, from ? pending.get(rowKey(from)) : undefined);
  pending.set(key, job);
  try {
    await job;
  } finally {
    if (pending.get(key) === job) pending.delete(key);
  }
}

/** Fits row `it`, added at `seq`, to the ground. `before`: the raise its copied height still lacks. Gives how much it was raised. */
async function raise(seq: number, it: MissionItem, home: { lat: number; lon: number }, before?: Promise<number>): Promise<number> {
  const [z, lacks] = await Promise.all([terrainAdjusted(it.z, it.x, it.y, home), before?.catch(() => 0) ?? 0]);
  if (z === null && lacks === 0) return 0;
  const now = useApp.getState();
  // Rows added before it meanwhile moved it down.
  const same = (m: MissionItem | undefined) => !!m && rowKey(m) === rowKey(it);
  const at = same(now.mission[seq]) ? seq : now.mission.findIndex(same);
  if (at < 0) return 0;
  const to = Math.round(((z ?? it.z) + lacks) * 10) / 10;
  const mission = now.mission.slice();
  mission[at] = { ...mission[at], z: to };
  now.set({ mission, missionDirty: true });
  return to - it.z;
}
