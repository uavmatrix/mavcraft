import { describe, expect, it } from "vitest";
import { changedWhen, changeKind } from "./paramEdits";
import { fromSensors } from "./paramFile";

const edit = (old: number, value: number, calibration?: boolean) => ({ old, value, atMs: 1, calibration });

describe("who changed a parameter", () => {
  it("is the user while the vehicle holds what they wrote", () => {
    const p = { name: "RTL_ALT", value: 3000 };
    expect(changeKind(p, { def: 1500, edit: edit(1500, 3000) })).toBe("byYou");
    // Something else wrote another value since.
    expect(changeKind({ ...p, value: 4000 }, { def: 1500, edit: edit(1500, 3000) })).toBe("other");
    // Set to the default by hand: still the user's change.
    expect(changeKind({ ...p, value: 1500 }, { def: 1500, edit: edit(3000, 1500) })).toBe("byYou");
    // Values travel as f32.
    expect(changeKind({ name: "ATC_RAT_RLL_P", value: Math.fround(0.2) }, { def: 0.135, edit: edit(0.135, 0.2) })).toBe("byYou");
  });

  it("tells two bitmasks apart that differ in one low bit", () => {
    const p = { name: "ARMING_CHECK", value: 2097148 };
    expect(changeKind(p, { def: 1, edit: edit(1, 2097150) })).toBe("other");
    expect(changeKind(p, { def: 2097150 })).toBe("other");
    // Too large for the f32 it is sent in: still the default.
    expect(changeKind({ name: "X", value: 20000000 }, { def: 20000001 })).toBeNull();
  });

  it("is the user for a compass offset typed by hand, a calibration for one it measured", () => {
    const p = { name: "COMPASS_OFS_X", value: 12 };
    expect(changeKind(p, { def: 0, edit: edit(0, 12) })).toBe("byYou");
    expect(changeKind(p, { def: 0 })).toBe("sensors");
    expect(changeKind({ name: "RC1_MIN", value: 1011 }, { def: 1100, edit: edit(1100, 1011, true) })).toBe("sensors");
    // A calibration that found the default.
    expect(changeKind({ name: "RC1_MIN", value: 1100 }, { def: 1100, edit: edit(1000, 1100, true) })).toBeNull();
  });

  it("is nobody at the default, and goes by writes when there is no default", () => {
    const p = { name: "WPNAV_SPEED", value: 500 };
    expect(changeKind(p, { def: 500 })).toBeNull();
    expect(changeKind(p, { def: 1000 })).toBe("other");
    expect(changeKind(p, {})).toBeNull();
    expect(changeKind(p, { written: true })).toBe("other");
  });
});

describe("values from a calibration or the sensors", () => {
  it("knows ArduPilot's and PX4's, with and without docs", () => {
    for (const n of [
      "AHRS_TRIM_X", "BARO1_DEVID", "BARO1_GND_PRESS", "COMPASS_DEV_ID2", "COMPASS_DIA_X", "COMPASS_ODI2_Y", "COMPASS_EXTERNAL", "COMPASS_EXTERN2",
      "COMPASS_ORIENT", "COMPASS_PRIO1_ID", "COMPASS_DEC", "INS_ACC_ID", "INS_GYR2_ID", "INS4_ACC_ID", "INS_ACCOFFS_X", "INS_ACC1_CALTEMP", "RC3_TRIM", "CAL_MAG0_ID",
    ])
      expect(fromSensors(n), n).toBe(true);
    expect(fromSensors("INS4_ACCOFFS_X", { cal: 1 } as never)).toBe(true);
  });
  it("leaves settings and counters out", () => {
    for (const n of ["ARMING_SKIPCHK", "BRD_TYPE", "COMPASS_USE", "INS_GYRO_FILTER", "STAT_BOOTCNT", "MIS_TOTAL", "SYSID_THISMAV", "RC7_OPTION", "BATT_CAPACITY"]) expect(fromSensors(n), n).toBe(false);
  });
});

it("names the year only when it isn't this one", () => {
  const now = new Date(2026, 11, 23).getTime();
  expect(changedWhen(new Date(2026, 10, 2, 21, 4).getTime(), now)).not.toContain("2026");
  expect(changedWhen(new Date(2025, 10, 2, 21, 4).getTime(), now)).toContain("2025");
});
