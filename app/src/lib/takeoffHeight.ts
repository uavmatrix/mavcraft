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
 * Heights typed for planes and not flown yet, m, by system id. The takeoff sets the
 * plane's TKOFF_ALT; once that has changed from what it `was` (null: not known
 * yet), the plane's value counts again.
 */
type Picked = Record<number, { alt: number; was: number | null }>;
const usePicked = create<Picked>(() => ({}));

type App = Pick<ReturnType<typeof useApp.getState>, "t" | "profile" | "params" | "paramsOf" | "settings">;

/** The vehicle takes off in ArduPlane's TAKEOFF mode, to its own TKOFF_ALT. */
function isPlane(app: App, vehicles: FleetVehicle[], sysid: number): boolean {
  const cmds = (app.t?.sysid === sysid ? app.profile?.commands : undefined) ?? vehicles.find((v) => v.sysid === sysid)?.commands;
  return cmds?.takeoff === "plane_takeoff_mode";
}

/** The plane's own TKOFF_ALT, or null while it isn't known. */
function ownHeight(app: App, vehicles: FleetVehicle[], sysid: number): number | null {
  const own = app.paramsOf === sysid ? app.params.TKOFF_ALT?.value : vehicles.find((v) => v.sysid === sysid)?.takeoff_alt;
  return own != null && own >= 1 ? own : null;
}

/** The height one plane is offered: typed, its own, or ArduPlane's default. */
function planeHeight(app: App, vehicles: FleetVehicle[], picked: Picked, sysid: number): number {
  const own = ownHeight(app, vehicles, sysid);
  const typed = picked[sysid];
  return typed && (typed.was === null || typed.was === own) ? typed.alt : (own ?? PLANE_TAKEOFF_ALT);
}

/**
 * One height for all of `sysids`: the app's, or for planes alone the highest of
 * theirs, so that none climbs lower than it is set to and a group can be spaced from there.
 */
function heightOf(app: App, vehicles: FleetVehicle[], picked: Picked, sysids: number[]): number {
  const planes = sysids.filter((s) => isPlane(app, vehicles, s));
  return planes.length && planes.length === sysids.length ? Math.max(...planes.map((s) => planeHeight(app, vehicles, picked, s))) : app.settings.takeoffAlt;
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
  const vehicles = useFleet.getState().vehicles;
  if (ids.length && ids.every((s) => isPlane(app, vehicles, s))) usePicked.setState(Object.fromEntries(ids.map((s) => [s, { alt, was: ownHeight(app, vehicles, s) }])));
  else app.setSettings({ takeoffAlt: alt });
}

/** Flown: the plane has the typed height as its own now. */
export function forgetTakeoffHeight(sysid: number) {
  usePicked.setState(({ [sysid]: _, ...rest }) => rest, true);
}

/** The planes among `sysids`: what a group with other vehicles in it needs a height of its own for. */
export function planesOf(sysids: number[]): number[] {
  const app = useApp.getState();
  const vehicles = useFleet.getState().vehicles;
  return sysids.filter((s) => isPlane(app, vehicles, s));
}
