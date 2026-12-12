// Links of the built-in simulators (lib/sitl.ts), in a module of its own so
// names, colours and video owners can tell a simulated vehicle from a real
// one without importing the simulator code.

/** Links of simulators the app started; kept out of "last time". */
export const simLinks = new Set<string>();

/** Whether `link` is the link of a simulator the app started. */
export const isSimLink = (link: string | null | undefined) => !!link && simLinks.has(link);

/**
 * The simulator's number as people read it ("Sim 2"): its instance + 1, from
 * its SERIAL0 TCP port (5760 + 10 × instance). Null for any other link.
 */
export function simNumber(link: string | null | undefined): number | null {
  if (!isSimLink(link)) return null;
  const port = Number(/:(\d+)$/.exec(link!)?.[1]);
  if (!Number.isInteger(port) || port < 5760 || (port - 5760) % 10 !== 0) return null;
  return (port - 5760) / 10 + 1;
}
