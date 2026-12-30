// Whether the active vehicle can start its mission now, as far as the app can
// tell before arming. ArduPilot only refuses AUTO after it has been armed
// ("Mode change to Auto failed: requires position", "init failed"), and PX4
// its Mission mode ("Switching to Mission is currently not available"), so the
// "Arm and start mission" slide waits for these instead of arming for
// nothing. Mirrors `autopilot::mission_start_blocker` in the core, which
// refuses the same before it arms.
import type { Telemetry } from "./core";

export type MissionBlock = "position" | "noMission";

/** MISSION_CURRENT.mission_state: the vehicle holds no mission. */
const NO_MISSION = 1;
/** EKF_STATUS_REPORT flag: absolute horizontal position. */
const EKF_POS_HORIZ_ABS = 16;

type Tel = Pick<Telemetry, "firmware" | "class" | "has_position" | "ekf_flags" | "has_ekf" | "mission_state">;

/** ArduPilot vehicles whose AUTO needs a position (ArduPlane flies it on dead reckoning). */
export function autoNeedsPosition(t: Pick<Telemetry, "firmware" | "class">): boolean {
  return t.firmware === "ardupilot" && (t.class === "copter" || t.class === "rover" || t.class === "boat" || t.class === "sub");
}

/** The vehicle has a position it can fly a mission on (ArduPilot: the EKF uses GPS). */
export function hasMissionPosition(t: Pick<Telemetry, "has_position" | "ekf_flags" | "has_ekf">): boolean {
  return t.has_ekf ? (t.ekf_flags & EKF_POS_HORIZ_ABS) !== 0 && t.has_position : t.has_position;
}

/** What keeps the mission from starting right now; empty when nothing the app knows of. */
export function missionBlocks(t: Tel | null | undefined): MissionBlock[] {
  if (!t) return [];
  if (t.mission_state === NO_MISSION) return ["noMission"];
  if (autoNeedsPosition(t) && !hasMissionPosition(t)) return ["position"];
  return [];
}
