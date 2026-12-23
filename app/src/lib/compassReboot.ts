// ArduPilot won't arm after a compass calibration was started, saved or not,
// until it reboots ("Compass calibrated requires reboot"). This remembers which
// vehicles that is true for, so the Compass page can say so before arming fails.
import { create } from "zustand";
import type { FleetVehicle } from "./core";
import { useFleet } from "./fleet";
import { onRebootSent } from "./rebootWatch";
import { useApp } from "./store";

// Shared by all windows (Setup pages open in their own), so kept in localStorage.
const KEY = "mavcraft.compassCalReboot";

function load(): number[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "number") : [];
  } catch {
    return [];
  }
}

export const useCompassCalReboot = create<{ sysids: readonly number[]; rebooting: readonly number[] }>(() => ({ sysids: load(), rebooting: [] }));

function save(sysids: readonly number[]) {
  useCompassCalReboot.setState({ sysids });
  try {
    localStorage.setItem(KEY, JSON.stringify(sysids));
  } catch {
    /* storage full or off: this window still knows */
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) useCompassCalReboot.setState({ sysids: load() });
  });
}

/** A new app session (main window start): what happened before it says nothing now. */
export const resetCompassCal = () => save([]);

/** The vehicle accepted the start of a compass calibration. */
export function noteCompassCal(sysid: number) {
  const { sysids } = useCompassCalReboot.getState();
  if (!sysids.includes(sysid)) save([...sysids, sysid]);
}

export function clearCompassCal(sysid: number) {
  const { sysids } = useCompassCalReboot.getState();
  if (sysids.includes(sysid)) save(sysids.filter((x) => x !== sysid));
}

/** Whether a reboot asked for on the Compass page is under way: one at a time per vehicle. */
export function setCompassRebooting(sysid: number, on: boolean) {
  useCompassCalReboot.setState((s) => ({ rebooting: on ? [...new Set([...s.rebooting, sysid])] : s.rebooting.filter((x) => x !== sysid) }));
}

type Seen = Pick<FleetVehicle, "sysid" | "health" | "armed">;

/** The ones that may still wait: a vehicle that went away may have been
 *  restarted by hand, and one that is armed plainly has been. One this window
 *  hasn't seen yet (it just opened) says nothing. Pure. */
export function stillWaiting(sysids: readonly number[], fleet: Seen[], before: Seen[]): number[] {
  return sysids.filter((id) => {
    const v = fleet.find((x) => x.sysid === id);
    return v ? v.health !== "lost" && !v.armed : !before.some((x) => x.sysid === id);
  });
}

/** Follows reboots and the fleet, once per window at its start. Not done on
 *  import: lib/actions.ts, lib/fleet.ts and this file import each other. */
export function watchCompassReboots() {
  onRebootSent((sent) => {
    const sysid = useApp.getState().t?.sysid;
    if (sysid === undefined) return;
    sent.then(
      () => clearCompassCal(sysid),
      () => {},
    );
  });

  useFleet.subscribe((s, before) => {
    const { sysids } = useCompassCalReboot.getState();
    if (!sysids.length) return;
    const left = stillWaiting(sysids, s.vehicles, before.vehicles);
    if (left.length !== sysids.length) save(left);
  });
}
