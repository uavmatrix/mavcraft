// Adding a waypoint where the user clicks a Plan map, 2D or 3D.
import type { MissionItem } from "./core";
import { useGeo } from "./geofence";
import { useLanding } from "./landingState";
import { useDelivery } from "./deliveryState";
import { CMD, newWaypoint } from "./mission";
import { defaultFrameFor } from "./missionCommands";
import { verifyHeight, withPlannerDefaults } from "./planner";
import { live, useApp } from "./store";
import { useSurvey } from "./surveyState";

/** Row 0 of a new mission: home, from the vehicle when it knows one. */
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
    z: 0,
  };
}

/** A click on the Plan map adds a waypoint there, unless a fence, rally, survey
 *  or landing pattern is being edited (those take the clicks). */
export function addWaypointAt(lat: number, lon: number): boolean {
  if (useGeo.getState().layer !== "mission") return false;
  if (useSurvey.getState().shape) return false;
  if (useLanding.getState().pattern) return false;
  // While a delivery is being edited, a click moves its drop point.
  const d = useDelivery.getState().delivery;
  if (d) {
    useDelivery.getState().set({ delivery: { ...d, at: { lat, lon } } });
    return true;
  }
  appendWaypoint(lat, lon);
  return true;
}

/** A waypoint at the end of the plan, at this place, selected ("Add waypoint here"). */
export function appendWaypoint(lat: number, lon: number) {
  const s = useApp.getState();
  const items = s.mission.length ? [...s.mission] : [homeItem()];
  items.push(withPlannerDefaults(newWaypoint(items.length, lat, lon, s.settings.defaultWpAlt, defaultFrameFor(s.settings.defaultFrame, s.t?.firmware))));
  s.set({ mission: items, missionDirty: true, selectedWp: items.length - 1 });
  void verifyHeight(items.length - 1);
}
