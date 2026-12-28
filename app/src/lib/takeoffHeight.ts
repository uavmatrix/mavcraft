// How high Takeoff climbs when nobody typed a height. A fixed-wing ArduPlane
// climbs to its own TKOFF_ALT and then circles there, so its height is the one
// set on the plane. The app's takeoff height is a multirotor's: 10 m is a hover,
// but a plane in a banked circle at 10 m is about to hit something, and sending
// it would also overwrite the plane's own setting.
import { create } from "zustand";
import type { FleetVehicle } from "./core";
import { useFleet } from "./fleet";
import { useApp } from "./store";

/** ArduPlane's own default for TKOFF_ALT, m: for a plane whose parameters aren't here. */
export const PLANE_TAKEOFF_ALT = 50;

/**
 * Heights typed for planes and not flown yet, m, by system id. The takeoff sets
 * the plane's TKOFF_ALT; once that has changed (`was`), the plane's value counts again.
 */
type Picked = Record<number, { alt: number; was: number }>;
const usePicked = create<Picked>(() => ({}));

type App = Pick<ReturnType<typeof useApp.getState>, "t" | "profile" | "params" | "paramsOf" | "settings">;

/** The plane's own takeoff height, or null for a vehicle that takes off to the app's. */
function ownHeight(app: App, vehicles: FleetVehicle[], sysid: number): number | null {
  const cmds = (app.t?.sysid === sysid ? app.profile?.commands : undefined) ?? vehicles.find((v) => v.sysid === sysid)?.commands;
  if (cmds?.takeoff !== "plane_takeoff_mode") return null;
  const own = app.paramsOf === sysid ? app.params.TKOFF_ALT?.value : undefined;
  return own !== undefined && own >= 1 ? own : PLANE_TAKEOFF_ALT;
}

/** One height for all of `sysids`: the highest of their own when they are all fixed-wing planes, else the app's. */
function heightOf(app: App, vehicles: FleetVehicle[], picked: Picked, sysids: number[]): number {
  const own = sysids.map((s) => {
    const h = ownHeight(app, vehicles, s);
    return h !== null && picked[s]?.was === h ? picked[s].alt : h;
  });
  return own.length && own.every((h) => h !== null) ? Math.max(...(own as number[])) : app.settings.takeoffAlt;
}

/** The takeoff height (m above home) to offer for `sysids`; the active vehicle when left out. */
export function takeoffHeight(sysids?: number[]): number {
  const app = useApp.getState();
  return heightOf(app, useFleet.getState().vehicles, usePicked.getState(), sysids ?? (app.t ? [app.t.sysid] : []));
}

/** `takeoffHeight`, kept up to date. */
export function useTakeoffHeight(sysids?: number[]): number {
  const vehicles = useFleet((f) => f.vehicles);
  const picked = usePicked();
  return useApp((s) => heightOf(s, vehicles, picked, sysids ?? (s.t ? [s.t.sysid] : [])));
}

/** The operator typed a takeoff height for `sysids` (the active vehicle when left out). */
export function setTakeoffHeight(alt: number, sysids?: number[]) {
  const app = useApp.getState();
  const ids = sysids ?? (app.t ? [app.t.sysid] : []);
  const own = ids.map((s) => ownHeight(app, useFleet.getState().vehicles, s));
  if (own.length && own.every((h) => h !== null)) usePicked.setState(Object.fromEntries(ids.map((s, i) => [s, { alt, was: own[i] as number }])));
  else app.setSettings({ takeoffAlt: alt });
}
