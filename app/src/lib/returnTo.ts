// Where a Return row takes the vehicle: home, or the rally point its autopilot
// would pick instead. The maps, the ground and airspace checks and the mission
// stats all ask here. ArduPilot: AP_Rally::calc_best_rally_or_home_location;
// PX4: RTL::findRtlDestination.
import { useMemo } from "react";
import type { MissionItem } from "./core";
import { distanceM } from "./geo";
import { useGeo, type RallyPoint } from "./geofence";
import { homeAmsl } from "./homeItem";
import { CMD, isRoutePoint } from "./mission";
import { paramValue } from "./paramNames";
import { useApp } from "./store";
import { planVehicle, usePlanVehicle, type PlanVehicle } from "./surveyState";
import type { LatLon } from "./survey";
import type { ReturnFlight } from "./terrainProfile";

/** The rally point the vehicle returns to from `from`, null for home. */
export type ReturnTo = (from: LatLon, home: LatLon) => RallyPoint | null;

const away = (a: LatLon, b: LatLon) => distanceM(a.lat, a.lon, b.lat, b.lon);

/** The rule of this vehicle for these rally points; undefined when it always goes home. */
export function returnToRule(rally: RallyPoint[], v: PlanVehicle): ReturnTo | undefined {
  if (!rally.length) return undefined;
  const p = (name: string) => paramValue(v.params, name, v.firmware);
  const nearest = (from: LatLon, of = rally) => of.reduce((a, b) => (away(from, b) < away(from, a) ? b : a));
  if (v.firmware === "ardupilot") {
    const copter = v.class === "copter";
    const plane = v.class === "plane";
    // Farther than this home is used (0: no limit), and with INCL_HOME home is, when it is closer.
    const limit = (p("RALLY_LIMIT_KM") ?? (copter ? 0.3 : plane ? 5 : 0.5)) * 1000;
    const inclHome = (p("RALLY_INCL_HOME") ?? (plane ? 0 : 1)) !== 0;
    return (from, home) => {
      const r = nearest(from);
      const d = away(from, r);
      return (limit > 0 && d > limit) || (inclHome && d >= away(from, home)) ? null : r;
    };
  }
  // PX4: the closest of home and the rally points more than 10 m from home. Its other return types may go to a mission landing instead.
  if (v.firmware === "px4" && (p("RTL_TYPE") ?? 0) === 0)
    return (from, home) => {
      const far = rally.filter((r) => away(home, r) > 10);
      const r = far.length ? nearest(from, far) : null;
      return r && away(from, r) + 2 < away(from, home) ? r : null;
    };
  return undefined;
}

/** Whether a connected vehicle doesn't have the plan's rally points yet, so that it would fly home. */
export const rallyUnsent = (): boolean => useGeo.getState().rallyDirty && useApp.getState().vehicleSeen;

/** The rule for the vehicle a plan is worked out for (planVehicle) and the rally points on the map. */
export const returnTo = (): ReturnTo | undefined => returnToRule(useGeo.getState().rally, planVehicle());

/** The rally points and the parameters returnToRule reads, as text: another one when the place to return to may be. */
export function returnToKey(rally = useGeo.getState().rally): string {
  if (!rally.length) return "";
  const v = planVehicle();
  return JSON.stringify([rally, rallyUnsent(), v.firmware, v.class, ...["RALLY_LIMIT_KM", "RALLY_INCL_HOME", "RTL_TYPE"].map((n) => paramValue(v.params, n, v.firmware) ?? null)]);
}

/** returnTo for a component: a new function when the place to return to may be another. */
export function useReturnTo(): ReturnTo | undefined {
  const rally = useGeo((g) => g.rally);
  const v = usePlanVehicle();
  return useMemo(() => returnToRule(rally, v), [rally, v]);
}

/** A rally point's height over home, m; null when its frame needs a height that isn't known. `ground`: under the point; `home`: at home, both above sea level. */
export function rallyOverHome(r: RallyPoint, ground: number | null, home: number | null): number | null {
  if (r.frame === undefined) return r.alt;
  const amsl = r.frame === 0 ? r.alt : ground === null ? null : ground + r.alt;
  return amsl === null || home === null ? null : amsl - home;
}

/**
 * The least height over home the vehicle comes back at; null: the height it has.
 * `rally`: the rally point's own height over home, null for home. ArduCopter takes the
 * higher of it and RTL_ALT, ArduPlane flies to it, and PX4 comes RTL_RETURN_ALT over it.
 */
export function returnHeight(ret: { alt: number | null; slope: boolean; over?: boolean }, rally: number | null): number | null {
  if (rally === null) return ret.alt;
  if (ret.slope) return rally;
  return ret.over ? rally + (ret.alt ?? 0) : Math.max(rally, ret.alt ?? 0);
}

/** The rally points the Return rows of a plan end at. */
export function rallyTaken(items: MissionItem[], to: ReturnTo | undefined): RallyPoint[] {
  const h = items[0];
  if (!to || !h || (h.x === 0 && h.y === 0)) return [];
  const out: RallyPoint[] = [];
  let at: LatLon | null = null;
  for (const it of items) {
    if (isRoutePoint(it)) at = { lat: it.x, lon: it.y };
    const r = it.command === CMD.NAV_RETURN_TO_LAUNCH && at ? to(at, { lat: h.x, lon: h.y }) : null;
    if (r && !out.includes(r)) out.push(r);
  }
  return out;
}

/** Where a Return ends for the mission stats' walk, with the height over home it is flown at; null: home. */
export const returnPlace = (to: ReturnTo | undefined, ret: ReturnFlight | null, plan: MissionItem[]) => (from: LatLon) => {
  const home = plan[0];
  const r = home && to?.(from, { lat: home.x, lon: home.y });
  // The ground under the point isn't looked up here: a height counted from it is taken as unknown.
  return r ? { lat: r.lat, lon: r.lon, alt: ret ? returnHeight(ret, rallyOverHome(r, null, homeAmsl(plan))) : null } : null;
};
