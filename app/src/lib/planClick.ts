// Adding a waypoint where the user clicks a Plan map, 2D or 3D.
import { useGeo } from "./geofence";
import { useLanding } from "./landingState";
import { useDelivery } from "./deliveryState";
import { newWaypoint, newWaypointAlt } from "./mission";
import { defaultFrameFor } from "./missionCommands";
import { verifyHeight, withPlannerDefaults } from "./planner";
import { useApp } from "./store";
import { useSurvey } from "./surveyState";
import { homeItem } from "./homeItem";
import { closePoint } from "./planMap";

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
  closePoint();
  const items = s.mission.length ? [...s.mission] : [homeItem()];
  items.push(withPlannerDefaults(newWaypoint(items.length, lat, lon, newWaypointAlt(s.settings.defaultWpAlt, s.t?.firmware, s.t?.class), defaultFrameFor(s.settings.defaultFrame, s.t?.firmware))));
  s.set({ mission: items, missionDirty: true, selectedWp: items.length - 1 });
  void verifyHeight(items.length - 1);
}
