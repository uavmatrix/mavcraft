// Remembers the home the operator set on each vehicle and warns when the
// vehicle moves it to where it armed. ArduPilot and PX4 both lock a home set
// by command, so arming keeps it; older firmware and other flight stacks may
// not, and then Return to launch would come back to the wrong place.
import type { FleetVehicle } from "./core";
import { haversine } from "./fleetPlan";

/** Further than this from the home that was set: moved by the vehicle. */
export const HOME_MOVED_M = 5;
/** How long after arming a moved home counts as reset on arming. */
export const ARM_WINDOW_MS = 10_000;

interface Wanted {
  lat: number;
  lon: number;
  /** The vehicle reported this home at least once. */
  seen: boolean;
}

export interface HomeWatch {
  wanted: Map<number, Wanted>;
  armed: Map<number, boolean>;
  /** When each vehicle last armed, ms. */
  armedAt: Map<number, number>;
}

export const newHomeWatch = (): HomeWatch => ({ wanted: new Map(), armed: new Map(), armedAt: new Map() });

/** The operator set home at (lat, lon) and the vehicle accepted it. */
export function rememberHome(w: HomeWatch, sysid: number, lat: number, lon: number) {
  w.wanted.set(sysid, { lat, lon, seen: false });
}

type V = Pick<FleetVehicle, "sysid" | "armed" | "has_home" | "home_lat" | "home_lon">;

/**
 * One fleet update: the vehicles whose home moved away from the one that was
 * set within `ARM_WINDOW_MS` of arming. Each is reported once.
 */
export function homesResetOnArm(w: HomeWatch, vehicles: V[], now: number): number[] {
  const out: number[] = [];
  for (const v of vehicles) {
    const was = w.armed.get(v.sysid) ?? false;
    w.armed.set(v.sysid, v.armed);
    if (v.armed && !was) w.armedAt.set(v.sysid, now);
    const want = w.wanted.get(v.sysid);
    if (!want || !v.has_home) continue;
    const far = haversine([want.lat, want.lon], [v.home_lat, v.home_lon]) > HOME_MOVED_M;
    if (!far) {
      want.seen = true;
      continue;
    }
    // Not seen yet: the new home is still on its way.
    if (!want.seen) continue;
    const since = w.armedAt.get(v.sysid);
    if (v.armed && since !== undefined && now - since <= ARM_WINDOW_MS) out.push(v.sysid);
    // Moved at another time (another ground station, a mission's DO_SET_HOME):
    // that home is the operator's now too, so stop watching.
    w.wanted.delete(v.sysid);
  }
  return out;
}
