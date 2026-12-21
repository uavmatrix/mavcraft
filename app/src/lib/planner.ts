// Planner defaults for new waypoints (Mission Planner's planner options):
// spline or straight, hold time, acceptance radius, and "verify height",
// which keeps a relative-altitude waypoint at the same height above the
// ground as home by adding the terrain difference.
import type { MissionItem } from "./core";
import { CMD, ignoresAltitude } from "./mission";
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

/**
 * After adding item `seq`: with verify height on, raise or lower it by the terrain. Skips if the user changed it meanwhile.
 * `like`: the row its height was copied from. That height already fits the ground there, so only the difference
 * from that row counts; without one, the difference from home.
 */
export async function verifyHeight(seq: number, like: number | null = null) {
  if (!usePlanner.getState().verifyHeight) return;
  const s = useApp.getState();
  // A rover or boat drives on the ground or water: its waypoints keep altitude 0.
  if (ignoresAltitude(s.t?.firmware, s.t?.class)) return;
  const it = s.mission[seq];
  if (!it || (it.frame !== FRAME_RELATIVE && it.frame !== FRAME_RELATIVE_INT) || (it.x === 0 && it.y === 0)) return;
  const from = like === null ? null : s.mission[like];
  const home = from ? { lat: from.x, lon: from.y } : planHome(s.mission);
  if (!home) return;
  const z = await terrainAdjusted(it.z, it.x, it.y, home);
  if (z === null) return;
  const now = useApp.getState();
  const cur = now.mission[seq];
  if (!cur || cur.x !== it.x || cur.y !== it.y || cur.z !== it.z) return;
  const mission = now.mission.slice();
  mission[seq] = { ...cur, z };
  now.set({ mission, missionDirty: true });
}
