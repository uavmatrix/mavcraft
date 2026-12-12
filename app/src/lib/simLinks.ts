// Links of the built-in simulators (lib/sitl.ts), in a module of its own so
// names, colours and video owners can tell a simulated vehicle from a real
// one without importing the simulator code. Pop-out windows don't track
// these: there a vehicle's own `sim` flag (from the core) says it.

/** Links of simulators this window started, with each simulator's system id; kept out of "last time". */
export const simLinks = new Map<string, number>();

/** Whether `link` is the link of a simulator the app started. */
export const isSimLink = (link: string | null | undefined) => !!link && simLinks.has(link);

/**
 * A simulator's number as people read it ("Sim 2"): its instance + 1, from
 * its SERIAL0 TCP port (5760 + 10 × instance). Only for a link known to be a
 * simulator's (`FleetVehicle.sim`, `isSimLink`).
 */
export function simNumber(link: string | null | undefined): number | null {
  const port = Number(/:(\d+)$/.exec(link ?? "")?.[1]);
  if (!Number.isInteger(port) || port < 5760 || (port - 5760) % 10 !== 0) return null;
  return (port - 5760) / 10 + 1;
}
