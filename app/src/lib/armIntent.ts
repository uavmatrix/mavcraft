// Which mode changes do nothing while the vehicle is disarmed. Pure (tested);
// the flow around it is in armFirst.ts.
import type { VehicleCommands } from "./core";

export type ArmIntent = "takeoff" | "mission";

/**
 * What arming would start, when a switch to `mode` does nothing while the
 * vehicle is disarmed: its TAKEOFF mode, or its mission mode. Mirrors the
 * core's `autopilot::waits_for_arming`.
 */
export function waitsForArming(cmds: VehicleCommands | null | undefined, mode: string): ArmIntent | null {
  if (!cmds?.supported || !mode) return null;
  const m = mode.toUpperCase();
  if (cmds.takeoff_mode && cmds.takeoff_mode.toUpperCase() === m) return "takeoff";
  if (cmds.mission && cmds.mission.toUpperCase() === m) return "mission";
  return null;
}
