import { describe, expect, it } from "vitest";
import { ardupilotStatus, armingParam, px4Status } from "./setupStatus";

const ps = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));

// What a freshly flashed ArduCopter board reports.
const fresh = { FRAME_CLASS: 0, FRAME_TYPE: 1, INS_ACCOFFS_X: 0, INS_ACCOFFS_Y: 0, INS_ACCOFFS_Z: 0, COMPASS_OFS_X: 0, COMPASS_OFS_Y: 0, COMPASS_OFS_Z: 0, RC1_MIN: 1100, RC1_MAX: 1900 };

describe("setup status", () => {
  it("flags every step on a freshly flashed 4.6 board", () => {
    expect(ardupilotStatus(ps({ ...fresh, ARMING_CHECK: 1 }))).toEqual({ frame: false, accel: false, compass: false, radio: false, arming: true });
  });

  it("marks a set-up vehicle done", () => {
    const s = ardupilotStatus(ps({ FRAME_CLASS: 1, FRAME_TYPE: 1, INS_ACCOFFS_X: 0.02, COMPASS_OFS_X: 5, RC1_MIN: 985, RC1_MAX: 2003, ARMING_CHECK: 1 }));
    expect(s).toEqual({ frame: true, accel: true, compass: true, radio: true, arming: true });
  });

  it("reads 4.7's ARMING_SKIPCHK (checks to skip, -1 = all)", () => {
    expect(ardupilotStatus(ps({ ...fresh, ARMING_SKIPCHK: 0 })).arming).toBe(true);
    expect(ardupilotStatus(ps({ ...fresh, ARMING_SKIPCHK: 64 })).arming).toBe(true);
    expect(ardupilotStatus(ps({ ...fresh, ARMING_SKIPCHK: -1 })).arming).toBe(false);
    expect(ardupilotStatus(ps(fresh)).arming).toBeUndefined();
    expect(armingParam(ps({ ARMING_SKIPCHK: 0 }))).toEqual({ name: "ARMING_SKIPCHK", all: 0, none: -1 });
    expect(armingParam(ps({ ARMING_CHECK: 1 }))).toEqual({ name: "ARMING_CHECK", all: 1, none: 0 });
  });

  it("says nothing before parameters load", () => {
    expect(ardupilotStatus({})).toEqual({ frame: undefined, accel: undefined, compass: undefined, radio: undefined, arming: undefined });
  });

  it("reads PX4's airframe and calibration", () => {
    expect(px4Status(ps({ SYS_AUTOSTART: 4001, CAL_ACC0_ID: 1310988, CAL_MAG0_ID: 197388, RC1_MIN: 990, RC1_MAX: 2010, RC_MAP_FLTMODE: 5 }))).toEqual({
      frame: true, accel: true, compass: true, radio: true, modes: true,
    });
    expect(px4Status(ps({ SYS_AUTOSTART: 0 })).frame).toBe(false);
  });

  it("needs PX4's sticks mapped before the radio is done", () => {
    const cal = { RC1_MIN: 990, RC1_MAX: 2010 };
    const mapped = { RC_MAP_ROLL: 1, RC_MAP_PITCH: 2, RC_MAP_YAW: 4, RC_MAP_THROTTLE: 3 };
    expect(px4Status(ps({ ...cal, ...mapped })).radio).toBe(true);
    expect(px4Status(ps({ ...cal, ...mapped, RC_MAP_YAW: 0 })).radio).toBe(false);
    expect(px4Status(ps({ ...cal, RC_MAP_ROLL: 0, RC_MAP_PITCH: 0, RC_MAP_YAW: 0, RC_MAP_THROTTLE: 0 })).radio).toBe(false);
    expect(px4Status(ps({ RC1_MIN: 1000, RC1_MAX: 2000, ...mapped })).radio).toBe(false);
  });

  it("goes by PX4's calibration ids, not the offsets", () => {
    // Calibrated with offsets of exactly 0 (PX4 SITL): done.
    expect(px4Status(ps({ CAL_ACC0_ID: 1310988, CAL_ACC0_XOFF: 0, CAL_MAG0_ID: 197388, CAL_MAG0_XOFF: 0 }))).toMatchObject({ accel: true, compass: true });
    // Never calibrated (ids 0): not done, even with a compass fitted.
    expect(px4Status(ps({ CAL_ACC0_ID: 0, CAL_MAG0_ID: 0, SYS_HAS_MAG: 1 }))).toMatchObject({ accel: false, compass: false });
    // No compass on the vehicle: nothing to calibrate.
    expect(px4Status(ps({ CAL_MAG0_ID: 0, SYS_HAS_MAG: 0 })).compass).toBe(true);
  });
});
