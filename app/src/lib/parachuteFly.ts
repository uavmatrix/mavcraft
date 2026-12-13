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

/** Release the active vehicle's parachute. Only after a hold or a slide (the Flight controls gadget). */
export function releaseParachute(): Promise<void | undefined> {
  return run(core.parachute("release"), "hardware.chute.fly.sent");
}
