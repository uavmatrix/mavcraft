// Where the simulator starts when the user hasn't picked a spot: the order of
// sources, kept pure so it can be tested. See lib/sitl.ts simHome().

/** Where the simulator's home came from, shown in the Simulator drawer. */
export type SimHomeFrom =
  | "picked" // the user dragged the pin or used the map's Simulate here
  | "plan" // Plan › Fly in simulator
  | "drone" // the connected drone's home
  | "lastDrone" // the home of the last drone that was connected (kept between runs)
  | "town"; // nothing to go by: a fixed default

export interface SimHome {
  lat: number;
  lon: number;
  from: SimHomeFrom;
}

type Pos = { lat: number; lon: number } | null | undefined;

/** No drone has been connected yet: ArduPilot's usual SITL field (CMAC, Canberra), open ground. */
export const DEFAULT_SIM_HOME = { lat: -35.363261, lon: 149.16523 };

export interface SimHomeInputs {
  /** A spot the user chose; `from` "picked" or "plan", else ignored. */
  saved: { lat: number; lon: number; from: string };
  /** Home of the drone connected now (not a simulator). */
  droneHome?: Pos;
  /** Home of the last real drone connected, remembered between runs. */
  lastDroneHome?: Pos;
}

export const validPos = (p: Pos): p is { lat: number; lon: number } =>
  !!p && Number.isFinite(p.lat) && Number.isFinite(p.lon) && (p.lat !== 0 || p.lon !== 0) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180;

/**
 * A spot the user chose (pin, map menu, plan) wins. Otherwise the connected
 * drone's home, then the home of the last drone connected, then a fixed town.
 */
export function chooseSimHome(i: SimHomeInputs): SimHome {
  const s = i.saved;
  if (validPos(s) && (s.from === "picked" || s.from === "plan")) return { lat: s.lat, lon: s.lon, from: s.from };
  if (validPos(i.droneHome)) return { lat: i.droneHome.lat, lon: i.droneHome.lon, from: "drone" };
  if (validPos(i.lastDroneHome)) return { lat: i.lastDroneHome.lat, lon: i.lastDroneHome.lon, from: "lastDrone" };
  return { ...DEFAULT_SIM_HOME, from: "town" };
}

/**
 * The "go back to automatic" link for a picked spot: what the simulator would
 * start at without it, so with no drone connected it doesn't offer the
 * drone's home. Keys under `sim.`: label and hint.
 */
export function autoHomeKeys(i: Omit<SimHomeInputs, "saved">): { label: string; hint: string } {
  const from = chooseSimHome({ ...i, saved: { lat: 0, lon: 0, from: "" } }).from;
  if (from === "drone") return { label: "homeAuto", hint: "homeAutoHint" };
  if (from === "lastDrone") return { label: "homeAutoLast", hint: "homeAutoHint" };
  return { label: "homeAutoTown", hint: "homeAutoTownHint" };
}

/** Longitude into [-180, 180): the map lets you pan past ±180°. */
export const wrapLon = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;
