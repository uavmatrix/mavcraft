// The Fly view's delivery controls: which vehicle has a gripper or a winch,
// and sending to it. The commands are in the core (delivery.rs); the mission
// side is in delivery.ts.
import { core, type FleetVehicle, type WinchCmd } from "./core";
import { run } from "./actions";
import { pv } from "./delivery";
import { useApp } from "./store";

type Params = Parameters<typeof pv>[0];

/** ArduPilot with the gripper library on (GRIP_ENABLE 1). */
export const hasGripper = (firmware: string | null | undefined, p: Params) => firmware === "ardupilot" && pv(p, "GRIP_ENABLE") === 1;

/** ArduCopter with a winch set up (WINCH_TYPE > 0; the winch library is Copter's). */
export const hasWinch = (firmware: string | null | undefined, cls: string | null | undefined, p: Params) => firmware === "ardupilot" && cls === "copter" && (pv(p, "WINCH_TYPE") ?? 0) > 0;

/** The Delivery button shows for the active vehicle when it has a gripper or a winch. */
export function deliveryShown(targets: Pick<FleetVehicle, "active">[]): boolean {
  const s = useApp.getState();
  if (!targets.some((v) => v.active)) return false;
  const fw = s.profile?.kind.firmware;
  return hasGripper(fw, s.params) || hasWinch(fw, s.profile?.kind.class, s.params);
}

/** The vehicle the controls act on: the active one (the one the operator confirmed for). */
export const deliveryTarget = (targets: Pick<FleetVehicle, "active" | "sysid">[]): number | undefined => targets.find((v) => v.active)?.sysid;

export function gripperCmd(action: "release" | "grab", sysid: number | undefined) {
  if (sysid === undefined) return Promise.resolve(undefined);
  return run(core.gripper(action, sysid), action === "release" ? "delivery.fly.released" : undefined);
}

export function winchCmd(cmd: WinchCmd, sysid: number | undefined) {
  if (sysid === undefined) return Promise.resolve(undefined);
  return run(core.winch(cmd, sysid));
}

export function abortDrop(sysid: number | undefined) {
  if (sysid === undefined) return Promise.resolve(undefined);
  return run(core.abortDelivery(sysid), "delivery.fly.aborted");
}
