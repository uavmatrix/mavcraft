// Abort landing (go-around): offered only while the vehicle is flying a
// mission landing item in AUTO, which is the only time ArduPlane accepts
// MAV_CMD_DO_GO_AROUND. A fixed-wing landing climbs out to the landing's
// abort altitude and flies the landing again; a QuadPlane's VTOL descent
// climbs back up and repeats it.
import { core, type Telemetry, type VehicleCommands } from "./core";
import { run } from "./actions";
import { guard } from "./safety";

/** MAV_CMDs ArduPlane aborts: NAV_LAND, NAV_VTOL_LAND, NAV_PAYLOAD_PLACE. */
export const GO_AROUND_ITEMS: readonly number[] = [21, 85, 94];

type Tel = Pick<Telemetry, "armed" | "mode" | "nav_command">;

/** Whether the Abort landing button should show for this vehicle right now. */
export function canAbortLanding(cmds: VehicleCommands | null | undefined, t: Tel | null | undefined): boolean {
  return !!cmds?.supported && !!cmds.go_around && !!t?.armed && t.mode === "AUTO" && GO_AROUND_ITEMS.includes(t.nav_command);
}

/** Send the go-around (it makes the vehicle safer, so guard() doesn't ask). */
export function abortLanding(): Promise<boolean> {
  return guard({ kind: "goAround" }, () => run(core.goAround(0), "actions.goingAround"));
}
