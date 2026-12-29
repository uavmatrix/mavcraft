// How high Takeoff climbs when nobody typed a height. A fixed-wing ArduPlane
// climbs to its own TKOFF_ALT and then circles there, so its height is the one
// set on the plane. The app's takeoff height is a multirotor's: 10 m is a hover,
// but a plane in a banked circle at 10 m is about to hit something, and sending
// it would also overwrite the plane's own setting.
import { create } from "zustand";
import { core, type FleetVehicle } from "./core";
import { refreshFleet, useFleet } from "./fleet";
import { useApp } from "./store";

/** ArduPlane's own default for TKOFF_ALT, m: for a plane whose parameters aren't here. */
export const PLANE_TAKEOFF_ALT = 50;

/**
 * Heights typed for planes and not flown yet, m, by system id. The takeoff sets the
 * plane's TKOFF_ALT; once that has changed from what it `was` (null: not known
 * yet, filled in below), the plane's value counts again.
 */
type Picked = Record<number, { alt: number; was: number | null }>;
const usePicked = create<Picked>(() => ({}));

type App = Pick<ReturnType<typeof useApp.getState>, "t" | "profile" | "params" | "paramsOf" | "settings">;

/**
 * The vehicle takes off in ArduPlane's TAKEOFF mode, to its own TKOFF_ALT. While
 * its parameters are on their way nobody knows whether it is a QuadPlane: it
 * counts as a fixed-wing, since a hover at 50 m does no harm and a circle at 10 m does.
 */
function isPlane(app: App, vehicles: FleetVehicle[], sysid: number): boolean {
  const v = vehicles.find((x) => x.sysid === sysid);
  const own = app.t?.sysid === sysid ? app.profile : null;
  const kind = own?.kind ?? v;
  const takeoff = (own?.commands ?? v?.commands)?.takeoff;
  return takeoff === "plane_takeoff_mode" || (!takeoff && kind?.firmware === "ardupilot" && kind.class === "plane" && kind.vtol === "unknown");
}

/** The plane's own TKOFF_ALT, or null while it isn't known. */
function ownHeight(app: App, vehicles: FleetVehicle[], sysid: number): number | null {
  // The core has it before the app does: parameters come over once all are loaded.
  const own = (app.paramsOf === sysid ? app.params.TKOFF_ALT?.value : undefined) ?? vehicles.find((v) => v.sysid === sysid)?.takeoff_alt;
  return own != null && own >= 1 ? own : null;
}

/** The height one plane is offered: typed, its own, or ArduPlane's default. */
function planeHeight(app: App, vehicles: FleetVehicle[], picked: Picked, sysid: number): number {
  const own = ownHeight(app, vehicles, sysid);
  const typed = picked[sysid];
  return typed && (typed.was === null || own === null || typed.was === own) ? typed.alt : (own ?? PLANE_TAKEOFF_ALT);
}

/**
 * A height was typed before the plane's own is known: note that one as soon as it
 * arrives, so that a later change of it counts.
 */
let stopWaiting: (() => void) | null = null;
function waitForOwn() {
  if (stopWaiting) return;
  const note = () => {
    const known = Object.entries(usePicked.getState()).flatMap(([id, p]) => {
      const own = p.was === null ? ownHeight(useApp.getState(), useFleet.getState().vehicles, +id) : null;
      return own === null ? [] : [[id, { ...p, was: own }]];
    });
    if (known.length) usePicked.setState(Object.fromEntries(known));
    if (Object.values(usePicked.getState()).some((p) => p.was === null)) return;
    stopWaiting?.();
    stopWaiting = null;
  };
  const stops = [useApp.subscribe((s, prev) => s.params !== prev.params && note()), useFleet.subscribe((s, prev) => s.vehicles !== prev.vehicles && note())];
  stopWaiting = () => stops.forEach((stop) => stop());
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
  if (!ids.length || !ids.every((s) => isPlane(app, vehicles, s))) return app.setSettings({ takeoffAlt: alt });
  const typed = ids.map((s) => [s, { alt, was: ownHeight(app, vehicles, s) }] as const);
  usePicked.setState(Object.fromEntries(typed));
  if (typed.some(([, p]) => p.was === null)) waitForOwn();
}

/**
 * Before a takeoff of the active vehicle: a plane whose parameters are still on
 * their way (it was just made active or just connected, and a slow link takes a
 * minute) is asked for its TKOFF_ALT alone. The core sets the height from that
 * parameter and refuses the takeoff as "Unknown parameter" without it; the
 * fleet list then has the plane's own height too, for the dialog to show.
 */
export async function readOwnHeight(sysid: number): Promise<void> {
  const app = useApp.getState();
  if (app.t?.sysid !== sysid || !isPlane(app, useFleet.getState().vehicles, sysid)) return;
  if (app.paramsOf === sysid && app.params.TKOFF_ALT) return;
  const got = await core.readParams(["TKOFF_ALT"]).catch(() => null);
  if (got?.length) await refreshFleet();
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
