// Reboot the autopilot and read its parameters again once it is back, for
// settings that only apply at boot (the compass order, for one). The core's
// link recovery keeps the old parameter cache, so without this a page would
// keep showing what the vehicle had before the reboot.
import type { LinkHealth } from "./core";

export interface RebootDeps {
  reboot: () => Promise<unknown>;
  /** The vehicle's link health now, or undefined while it isn't in the fleet. */
  health: () => LinkHealth | undefined;
  refresh: () => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Send the reboot, wait for the heartbeat to drop and come back, then
 * download the parameters again. Resolves true once they are read, false if
 * the vehicle didn't come back within about a minute and a half.
 */
export async function rebootAndReload({ reboot, health, refresh, sleep = pause }: RebootDeps): Promise<boolean> {
  await reboot();
  const up = () => health() === "ok";
  // The heartbeat stops while it restarts. A fast board can be back before
  // the link counts as stale: after 15 s, go on as if it went down.
  for (let i = 0; i < 30 && up(); i++) await sleep(500);
  for (let i = 0; i < 120 && !up(); i++) await sleep(500);
  if (!up()) return false;
  // Give it a moment to load its parameters, then ask; retry while it settles.
  for (let i = 0; i < 6; i++) {
    await sleep(i === 0 ? 2000 : 4000);
    try {
      await refresh();
      return true;
    } catch {
      /* still starting */
    }
  }
  return false;
}
