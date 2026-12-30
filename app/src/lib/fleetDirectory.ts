// Every drone the user knows by name, as plain data: the vehicles in the
// fleet (with the names the app shows for them), open links where no vehicle
// has been heard yet, UAVcast drones and named links from earlier, and saved
// fleets. lib/fleet.ts fills it; the AI assistant reads it (lib/ai/context.ts)
// so it can find a drone by the name the user calls it. This module imports
// nothing, so a reader of it can't reach the vehicle through it.

export interface DirectoryVehicle {
  sysid: number;
  compid: number;
  /** The name the app shows for it (Name and colour, the link's name, "Sim 2", "Copter 4"). */
  name: string;
  /** Other names it goes by: the link's name, the UAVcast board name, the name given in Name and colour. */
  aliases: string[];
  link: string;
  /** The link as the Connections drawer shows it ("UAVcast · DF3", "udp:0.0.0.0:14550"). */
  linkLabel: string;
  /** The one Setup, Parameters, Tools and the HUD show now. */
  active: boolean;
  /** "ok", "stale" (not heard for a moment) or "lost". */
  health: string;
  /** Since it was last heard, ms. */
  ageMs: number;
  firmware: string | null;
  flavor?: string;
  class: string | null;
  armed: boolean;
  airborne: boolean;
  mode: string;
  sim: boolean;
  highLatency: boolean;
  batteryRemaining: number | null;
  gpsFix: number;
  gpsSats: number;
  hasPosition: boolean;
  lat: number;
  lon: number;
  altRel: number;
}

/** A link MavCraft knows, open or remembered from earlier. */
export interface DirectoryLink {
  url: string;
  /** The name the user gave it, or the UAVcast board name ("" when none). */
  name: string;
  /** The UAVcast board name (DF1 ...), when it is a UAVcast drone that sent one. */
  boardName?: string;
  label: string;
  open: boolean;
}

export interface Directory {
  vehicles: DirectoryVehicle[];
  /** Open links and links remembered by name (UAVcast drones, renamed links). */
  links: DirectoryLink[];
  /** Names given in Name and colour, by system id (also for drones not connected now). */
  vehicleNames: Record<number, string>;
  /** Saved fleets and the links in each. */
  fleets: { name: string; links: string[] }[];
}

const EMPTY: Directory = { vehicles: [], links: [], vehicleNames: {}, fleets: [] };

let source: () => Directory = () => EMPTY;
let linkOf: (sysid: number) => string | undefined = () => undefined;
let shower: (sysid: number) => Promise<boolean> = async () => false;

/** lib/fleet.ts says where the directory comes from, and the link of a vehicle in the fleet. */
export function setFleetDirectory(f: () => Directory, link: (sysid: number) => string | undefined = () => undefined) {
  source = f;
  linkOf = link;
}

/** The link a vehicle in the fleet is on (cheap enough to ask on every update). */
export const linkOfVehicle = (sysid: number): string | undefined => linkOf(sysid);

export function fleetDirectory(): Directory {
  return source();
}

/**
 * lib/fleet.ts gives the function that makes a vehicle the shown one, the
 * same as clicking it in the Fleet panel: its parameters load, MavCraft asks
 * it for full-rate telemetry (the old one for less) and a log stream from the
 * old one stops. It arms, commands and changes nothing on a drone.
 */
export function setVehicleShower(f: (sysid: number) => Promise<boolean>) {
  shower = f;
}

/** Show this vehicle in Setup, Parameters, Tools and the HUD, as a click in the Fleet panel does (a user's click on an assistant card). */
export function showVehicle(sysid: number): Promise<boolean> {
  return shower(sysid);
}
