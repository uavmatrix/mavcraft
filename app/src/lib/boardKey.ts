// Which flight controller is behind a system id, for what the app keeps to
// write to it later. Most drones have id 1, so the id alone would hand one
// drone's settings to the next. The logbook asks every vehicle for its serial.
import { refreshLogbook, useLogbook } from "./logbook";
import { fleetKey } from "./setupWizard";

/** The logbook's key of the flight controller on this system id ("fc:…") as last heard; null when it doesn't say. */
export function lastBoardKey(sysid: number): string | null {
  const key = fleetKey(useLogbook.getState().view, sysid);
  return key?.startsWith("fc:") ? key : null;
}

/** The same, asked for now: "asking" while its answer is on its way. */
export async function boardKey(sysid: number): Promise<string | null> {
  await refreshLogbook();
  return useLogbook.getState().view?.asking?.includes(sysid) ? "asking" : lastBoardKey(sysid);
}

/** Wait before asking again, ms. */
export const RETRY_MS = 500;

/** The same, waiting a few seconds for the answer. */
export async function boardKeySoon(sysid: number, tries = 10): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    const key = await boardKey(sysid);
    if (key !== "asking") return key;
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
  return null;
}
