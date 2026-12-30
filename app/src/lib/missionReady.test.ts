import { describe, expect, it } from "vitest";
import { missionBlocks } from "./missionReady";

const base = { firmware: "ardupilot" as const, class: "copter" as const, has_position: true, has_ekf: true, ekf_flags: 0x33f, mission_state: 2 };

describe("missionBlocks", () => {
  it("waits for the EKF to use GPS on a copter", () => {
    // A simulator ~20 s after start: GPS fix, EKF without absolute position.
    expect(missionBlocks({ ...base, ekf_flags: 0xa7 })).toEqual(["position"]);
    expect(missionBlocks({ ...base, has_position: false })).toEqual(["position"]);
    expect(missionBlocks(base)).toEqual([]);
    // No EKF reports: the position stream decides.
    expect(missionBlocks({ ...base, has_ekf: false, ekf_flags: 0 })).toEqual([]);
  });

  it("names a vehicle without a mission", () => {
    expect(missionBlocks({ ...base, mission_state: 1 })).toEqual(["noMission"]);
    // PX4 too: it arms, refuses Mission mode and is disarmed again.
    expect(missionBlocks({ ...base, firmware: "px4", mission_state: 1 })).toEqual(["noMission"]);
  });

  it("leaves planes and PX4 to say for themselves", () => {
    expect(missionBlocks({ ...base, class: "plane", ekf_flags: 0xa7 })).toEqual([]);
    expect(missionBlocks({ ...base, firmware: "px4", ekf_flags: 0xa7 })).toEqual([]);
    expect(missionBlocks(null)).toEqual([]);
  });
});
