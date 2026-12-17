// What the generic Land and Takeoff controls are on a vehicle, from the core's
// commands: a rover "lands" by holding where it is, a sub by surfacing, so the
// button names that mode; a vehicle with no takeoff gets no takeoff controls.
import type { VehicleCommands, Vtol } from "./core";

/** Modes that are a landing by name: the button keeps saying Land. */
const LANDINGS = new Set(["LAND", "QLAND"]);

/** The mode Land switches to when it isn't a landing (HOLD on a rover, SURFACE on a sub), else null. */
export function landAsMode(cmds: VehicleCommands | null | undefined): string | null {
  const l = cmds?.land;
  return l?.type === "mode" && !LANDINGS.has(l.mode) ? l.mode : null;
}

/**
 * The vehicle is known and has no takeoff (rover, boat, sub): takeoff controls
 * are left out. A plane whose `Q_ENABLE` hasn't loaded (`vtol` "unknown") keeps
 * them: its Takeoff asks the plane what it is.
 */
export const noTakeoff = (cmds: VehicleCommands | null | undefined, vtol?: Vtol) => !!cmds?.supported && !cmds.takeoff && vtol !== "unknown";
