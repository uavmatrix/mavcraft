// The Fly view's parachute release: which vehicle it is for and sending it.
// The setup and state logic is in parachute.ts; the command in the core.
import { core, type FleetVehicle } from "./core";
import { run } from "./actions";
import { canRelease } from "./parachute";
import { useApp } from "./store";

/** The Parachute button shows for the active vehicle while armed, with its parachute on and an output set. */
export function parachuteShown(targets: Pick<FleetVehicle, "active" | "armed">[]): boolean {
  const s = useApp.getState();
  return targets.some((v) => v.active && v.armed) && canRelease(s.t?.firmware, s.params);
}

/** The vehicle a release is for: the active one among `targets` (the one the operator confirmed for). */
export function parachuteTarget(targets: Pick<FleetVehicle, "active" | "sysid">[]): number | undefined {
  return targets.find((v) => v.active)?.sysid;
}

/**
 * Release vehicle `sysid`'s parachute. Only after a hold or a slide. The core
 * refuses if another vehicle became active since the operator confirmed.
 */
export function releaseParachute(sysid: number | undefined): Promise<void | undefined> {
  if (sysid === undefined) return Promise.resolve(undefined);
  return run(core.parachute("release", sysid), "hardware.chute.fly.sent");
}
