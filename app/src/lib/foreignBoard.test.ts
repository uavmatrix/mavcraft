import { describe, expect, it } from "vitest";
import { foreignPx4, pageParams } from "./foreignBoard";

describe("foreign boards", () => {
  it("knows a real PX4 by SYS_AUTOSTART", () => {
    expect(foreignPx4("px4", { SYS_AUTOSTART: 1, COM_ARM_WO_GPS: 1 })).toBe(false);
    expect(foreignPx4("px4", { FS_RC_ACT: 1 })).toBe(true);
    expect(foreignPx4("px4", {})).toBe(false);
    expect(foreignPx4("ardupilot", { FS_RC_ACT: 1 })).toBe(false);
  });
  it("picks a page's parameters by name parts", () => {
    const names = ["PID_ROLL_P", "ATT_PITCH_KP", "ARM_CHECK", "MODE_CH", "MOT_TYPE", "ESC_PROTO", "AIRFRAME_TYPE", "MAG_DEC", "SPIDER"];
    expect(pageParams("tuning", names)).toEqual(["ATT_PITCH_KP", "PID_ROLL_P"]);
    expect(pageParams("arming", names)).toEqual(["ARM_CHECK"]);
    expect(pageParams("modes", names)).toEqual(["MODE_CH"]);
    expect(pageParams("esc", names)).toEqual(["ESC_PROTO"]);
    expect(pageParams("frame", names)).toEqual(["AIRFRAME_TYPE", "MOT_TYPE"]);
    expect(pageParams("accel", names)).toEqual([]);
  });
});
