import { describe, expect, it } from "vitest";
import en from "../locales/en/failsafeTable.json";
import { failsafeChoices, failsafeWord, px4Word } from "./failsafeWords";

const say = (w: string) => w;

describe("failsafe words", () => {
  it("say what the setting does on each kind of vehicle", () => {
    // The same number means different things.
    expect(failsafeWord("copter", "BATT_FS_LOW_ACT", 2)).toBe("rtl");
    expect(failsafeWord("plane", "BATT2_FS_CRT_ACT", 2)).toBe("land");
    expect(failsafeWord("sub", "BATT_FS_LOW_ACT", 2)).toBe("disarm");
    expect(failsafeWord("copter", "FS_THR_ENABLE", 3)).toBe("land");
    expect(failsafeWord("copter", "FS_GCS_ENABLE", 3)).toBe("smartRtl");
    expect(failsafeWord("boat", "FS_ACTION", 2)).toBe("hold");
    expect(failsafeWord("copter", "FS_THR_ENABLE", 42)).toBeNull();
    expect(failsafeWord(null, "FS_THR_ENABLE", 1)).toBeNull();
  });
  it("all have a text", () => {
    for (const cls of ["copter", "plane", "rover", "sub"] as const)
      for (const name of ["BATT_FS_LOW_ACT", "FS_THR_ENABLE", "FS_GCS_ENABLE", "FS_EKF_ACTION", "FS_ACTION", "FS_SHORT_ACTN", "FS_LONG_ACTN", "FENCE_ACTION"])
        for (let v = 0; v < 10; v++) {
          const w = failsafeWord(cls, name, v);
          if (w) expect(en.do).toHaveProperty(w);
        }
    for (const name of ["COM_LOW_BAT_ACT", "NAV_RCL_ACT", "NAV_DLL_ACT", "GF_ACTION"]) for (const v of [0, 1]) if (px4Word(name, v)) expect(en.do).toHaveProperty(px4Word(name, v)!);
  });
  it("list a choice the firmware refuses to arm with only while it is set", () => {
    const o = [0, 1, 2, 3, 9].map((v) => ({ v, label: `own ${v}` }));
    expect(failsafeChoices("copter", "FS_GCS_ENABLE", o, 1, say).map((x) => x.v)).toEqual([0, 1, 3, 9]);
    expect(failsafeChoices("copter", "FS_GCS_ENABLE", o, 2, say).map((x) => x.v)).toEqual([0, 1, 2, 3, 9]);
    // One not known here keeps the vehicle's own name.
    expect(failsafeChoices("copter", "FS_GCS_ENABLE", o, 1, say).at(-1)).toEqual({ v: 9, label: "own 9" });
  });
  it("are there without the vehicle's own list too", () => {
    expect(failsafeChoices("sub", "FS_EKF_ACTION", [], 0, say)).toEqual([{ v: 0, label: "nothing" }, { v: 1, label: "warn" }, { v: 2, label: "disarm" }]);
    expect(failsafeChoices("copter", "RTL_ALT", [], 0, say)).toEqual([]);
  });
});
