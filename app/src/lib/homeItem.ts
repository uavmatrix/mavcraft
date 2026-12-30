// Row 0 of a new mission: home. One place for every way a plan gets started
// (map click, survey, landing pattern, delivery, Write), so they all agree.
import type { MissionItem } from "./core";
import { distanceM } from "./geo";
import { CMD, FRAME_GLOBAL, isNavWithPosition } from "./mission";
import { live, useApp } from "./store";

/**
 * Home from the vehicle when it knows one, with its height above sea level
 * (as ArduPilot reports row 0); else where the vehicle is, or nothing yet.
 */
export function homeItem(): MissionItem {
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
    z: t?.has_home && Number.isFinite(t.home_alt) ? t.home_alt : 0,
  };
}

/** The vehicle's home (above sea level), or null while it has none. */
export function vehicleHome(t: { has_home: boolean; home_lat: number; home_lon: number; home_alt: number } | null = live.t): { lat: number; lon: number; alt: number } | null {
  return t?.has_home ? { lat: t.home_lat, lon: t.home_lon, alt: Number.isFinite(t.home_alt) ? t.home_alt : 0 } : null;
}

/** The vehicle's home as text ("" while it has none), to work something out again when it is set or moved. */
export const useVehicleHomeKey = (): string => useApp((s) => vehicleHomeKey(s.t));

export function vehicleHomeKey(t: { has_home: boolean; home_lat: number; home_lon: number; home_alt: number } | null | undefined = live.t): string {
  return t?.has_home ? `${t.home_lat},${t.home_lon},${t.home_alt}` : "";
}

/**
 * The plan with a home row that has no spot yet (planned with no drone) filled
 * in from the vehicle's home, the home the plan is flown from. What the home
 * row shows, mission stats, Save and Write all use it, so they agree.
 */
export function withVehicleHome(items: MissionItem[], home = vehicleHome()): MissionItem[] {
  const h = items[0];
  if (!h || h.x !== 0 || h.y !== 0 || !home) return items;
  return [{ ...h, x: home.lat, y: home.lon, z: home.alt }, ...items.slice(1)];
}

/** Farther than this from the whole route, the vehicle isn't where it will take off (a plan written at the desk), m. */
const AWAY_M = 5000;
/** Home moved less than this is the same home: GPS drift, m along the ground and in height. */
const SAME_HOME_M = 10;
const SAME_HOME_ALT_M = 2;

/**
 * The plan as the vehicle flies it: from its own home, not from the one the
 * plan was made or saved with. Heights count from that home, so a plan made on
 * a hill and flown from the valley goes lower by as much. The same `items`
 * when nothing changes.
 */
export function fromVehicleHome(items: MissionItem[], home = vehicleHome()): MissionItem[] {
  const h = items[0];
  if (!home || !h || h.frame !== FRAME_GLOBAL || h.command !== CMD.NAV_WAYPOINT || (h.x === 0 && h.y === 0)) return items;
  if (distanceM(h.x, h.y, home.lat, home.lon) < SAME_HOME_M && Math.abs(h.z - home.alt) < SAME_HOME_ALT_M) return items;
  if (!items.some((it) => isNavWithPosition(it) && distanceM(it.x, it.y, home.lat, home.lon) < AWAY_M)) return items;
  return [{ ...h, x: home.lat, y: home.lon, z: home.alt }, ...items.slice(1)];
}

/** Home's height AMSL: the mission's home row, else the vehicle's home. */
export function homeAmsl(items: MissionItem[]): number | null {
  const h = items[0];
  if (h && h.frame === FRAME_GLOBAL && h.z !== 0 && (h.x !== 0 || h.y !== 0)) return h.z;
  const t = live.t;
  return t?.has_home && Number.isFinite(t.home_alt) ? t.home_alt : null;
}
