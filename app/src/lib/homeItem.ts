// Row 0 of a new mission: home. One place for every way a plan gets started
// (map click, survey, landing pattern, delivery, Write), so they all agree.
import type { MissionItem } from "./core";
import { CMD } from "./mission";
import { live } from "./store";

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
