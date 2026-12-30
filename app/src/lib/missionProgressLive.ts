// The active vehicle's progress along the mission on screen, for every map
// (2D, 3D and the map's own window). The maps' own frame loops keep it fresh.
import { create } from "zustand";
import type { MissionItem } from "./core";
import { useApp, live } from "./store";
import { useFleet, vehicleLinkOf } from "./fleet";
import { vehicleHomeKey, withVehicleHome } from "./homeItem";
import { missionProgress, type MissionProgress } from "./missionProgress";
import { syncView, usePlanOnVehicle, vehiclePlan } from "./planOnVehicle";
import { routeVertices, type Vertex } from "./terrainProfile";

export const useMissionProgress = create<{ p: MissionProgress | null; route: Vertex[] }>(() => ({ p: null, route: [] }));

/** Twice a second is plenty for a line on a map, and the 3D curtain is rebuilt each time. */
const EVERY_MS = 500;
let at = -Infinity;
/** The drone the progress is of: another one starts from nothing. */
let of = "";
let made: { mission: MissionItem[]; home: string } | null = null;

/** Call from a map's frame loop. */
export function refreshMissionProgress(now: number) {
  if (now - at < EVERY_MS) return;
  at = now;
  const { mission, profile, linkUrl } = useApp.getState();
  const t = live.t;
  const cur = useMissionProgress.getState();
  // Only for the mission the vehicle holds: an edited or another plan on screen isn't what it flies.
  const held = !!t?.armed && syncView(mission, t.sysid, vehiclePlan(t), usePlanOnVehicle.getState()).kind === "onVehicle";
  if (!held) {
    if (cur.p) useMissionProgress.setState({ p: null });
    return;
  }
  const home = vehicleHomeKey(t);
  let route = cur.route;
  if (made?.mission !== mission || made.home !== home) {
    made = { mission, home };
    route = routeVertices(withVehicleHome(mission));
  }
  const vehicle = `${vehicleLinkOf(t.sysid, useFleet.getState(), linkUrl) ?? ""}|${t.sysid}`;
  const p = missionProgress(vehicle === of ? cur.p : null, t, profile?.commands.mission ?? null, route, live.trail);
  of = vehicle;
  if (p !== cur.p || route !== cur.route) useMissionProgress.setState({ p, route });
}
