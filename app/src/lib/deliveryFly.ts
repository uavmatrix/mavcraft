// The Fly view's delivery controls: which vehicle has a gripper or a winch,
// and sending to it. The commands are in the core (delivery.rs); the mission
// side is in delivery.ts.
import { core, type FleetVehicle, type WinchCmd } from "./core";
import { run } from "./actions";
import { pv } from "./delivery";
import { useApp } from "./store";
import { askFor, guard, armedNow, type Action } from "./safety";
import i18n from "../i18n";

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

/** What the Package delivery gadget shows: the controls, or why there are none. */
export type DeliveryView = "noVehicle" | "waiting" | "unsupported" | "nothing" | "ready";

/** `loaded`: all of the vehicle's parameters are here, so a missing gripper or winch is really missing. */
export function deliveryView(v: { sysid: number | null; firmware: string | null | undefined; cls: string | null | undefined; params: Params; loaded: boolean }): DeliveryView {
  if (v.sysid === null) return "noVehicle";
  if (hasGripper(v.firmware, v.params) || hasWinch(v.firmware, v.cls, v.params)) return "ready";
  if (v.firmware && v.firmware !== "ardupilot") return "unsupported";
  return v.firmware && v.loaded ? "nothing" : "waiting";
}

/** Package delivery gadget size (its height follows what it shows). */
export const DELIVERY_SIZE = { w: 264, h: 296 };

/** The vehicle the controls act on: the active one (the one the operator confirmed for). */
export const deliveryTarget = (targets: Pick<FleetVehicle, "active" | "sysid">[]): number | undefined => targets.find((v) => v.active)?.sysid;

/** The safety question for moving the gripper or the winch (asked while armed, or over a satellite link). */
export const outputAction = (what: "gripper" | "winch"): Action => ({
  kind: "output",
  what: i18n.t(what === "gripper" ? "delivery.fly.whatGripper" : "delivery.fly.whatWinch"),
  critical: false,
});

/** Whether moving `what` asks the operator first right now. */
export const outputAsks = (what: "gripper" | "winch") => !!useApp.getState().t?.high_latency || askFor(outputAction(what), armedNow()) !== null;

/**
 * Open or close the gripper, through the safety guard. A release comes only
 * from a completed press-and-hold, which is its confirmation (`held`).
 */
export function gripperCmd(action: "release" | "grab", sysid: number | undefined, held = false) {
  if (sysid === undefined) return Promise.resolve(false);
  return guard(outputAction("gripper"), () => run(core.gripper(action, sysid), action === "release" ? "delivery.fly.released" : undefined), action === "release" && held);
}

/** Wind the line in (or another winch move), through the safety guard. */
export function winchCmd(cmd: WinchCmd, sysid: number | undefined) {
  if (sysid === undefined) return Promise.resolve(false);
  return guard(outputAction("winch"), () => run(core.winch(cmd, sysid)));
}

/** Send to the winch without asking: Stop, and a Lower press already confirmed. */
export function winchNow(cmd: WinchCmd, sysid: number | undefined) {
  if (sysid === undefined) return Promise.resolve(undefined);
  return run(core.winch(cmd, sysid));
}

export function abortDrop(sysid: number | undefined) {
  if (sysid === undefined) return Promise.resolve(undefined);
  return run(core.abortDelivery(sysid), "delivery.fly.aborted");
}
