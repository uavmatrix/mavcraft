// ArduPilot won't arm after a compass calibration was started, saved or not,
// until it reboots ("Compass calibrated requires reboot"). This remembers which
// vehicles that is true for, so the Compass page can say so before arming fails.
import { create } from "zustand";
import type { FleetVehicle } from "./core";
import { useFleet } from "./fleet";
import { onRebootSent } from "./rebootWatch";
import { useApp } from "./store";

export const useCompassCalReboot = create<{ sysids: readonly number[] }>(() => ({ sysids: [] }));

/** The vehicle accepted the start of a compass calibration. */
export function noteCompassCal(sysid: number) {
  useCompassCalReboot.setState((s) => (s.sysids.includes(sysid) ? s : { sysids: [...s.sysids, sysid] }));
}

export function clearCompassCal(sysid: number) {
  useCompassCalReboot.setState((s) => (s.sysids.includes(sysid) ? { sysids: s.sysids.filter((x) => x !== sysid) } : s));
}

/** The ones that may still wait: a vehicle that was away may have been
 *  restarted by hand, and one that is armed plainly has been. Pure. */
export function stillWaiting(sysids: readonly number[], fleet: Pick<FleetVehicle, "sysid" | "health" | "armed">[]): number[] {
  return sysids.filter((id) => fleet.some((v) => v.sysid === id && v.health !== "lost" && !v.armed));
}

onRebootSent((sent) => {
  const sysid = useApp.getState().t?.sysid;
  if (sysid === undefined) return;
  sent.then(
    () => clearCompassCal(sysid),
    () => {},
  );
});

useFleet.subscribe((s) => {
  const { sysids } = useCompassCalReboot.getState();
  if (!sysids.length) return;
  const left = stillWaiting(sysids, s.vehicles);
  if (left.length !== sysids.length) useCompassCalReboot.setState({ sysids: left });
});
