import { describe, expect, it } from "vitest";
import { actionOptions } from "./failsafeActions";
import type { Docs } from "./paramDocs";

const copter = [
  { v: 1, label: "Land" },
  { v: 2, label: "RTL" },
];

describe("actionOptions", () => {
  it("uses the vehicle's own docs first", () => {
    const docs = { BATT_FS_LOW_ACT: { v: { "0": "None", "1": "RTL", "2": "Land" } } } as unknown as Docs;
    expect(actionOptions(docs, "plane", "BATT_FS_LOW_ACT", copter)).toEqual([
      { v: 0, label: "None" },
      { v: 1, label: "RTL" },
      { v: 2, label: "Land" },
    ]);
  });
  it("falls back to Copter names only on a copter", () => {
    expect(actionOptions(null, "copter", "BATT_FS_LOW_ACT", copter)).toBe(copter);
    expect(actionOptions(null, "plane", "BATT_FS_LOW_ACT", copter)).toBeNull();
    expect(actionOptions(null, "rover", "FS_EKF_ACTION", copter)).toBeNull();
    expect(actionOptions(null, undefined, "FENCE_ACTION", copter)).toBeNull();
  });
});
