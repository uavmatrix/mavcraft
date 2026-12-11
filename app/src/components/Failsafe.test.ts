import { describe, expect, it } from "vitest";
import { safetyLikeParams } from "./Failsafe";

describe("safetyLikeParams", () => {
  it("picks failsafe, return, battery, fence and arming names", () => {
    const names = ["FS_RC_ACT", "RTL_HEIGHT", "BAT_LOW_V", "GEO_RADIUS", "ARM_CHECK", "LAND_SPD", "COM_RC_LOSS_T", "PID_ROLL_P", "IMU_FILTER", "MAG_DEC", "SAFE_MODE", "FS2_ACTION"];
    expect(safetyLikeParams(names)).toEqual(["ARM_CHECK", "BAT_LOW_V", "COM_RC_LOSS_T", "FS2_ACTION", "FS_RC_ACT", "GEO_RADIUS", "LAND_SPD", "RTL_HEIGHT", "SAFE_MODE"]);
  });
  it("does not match words inside other words", () => {
    expect(safetyLikeParams(["FSTEP", "CHARM_X", "ISLAND", "BATTLE"])).toEqual([]);
  });
});
