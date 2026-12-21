import { describe, expect, it } from "vitest";
import { modeChannels, modeParams } from "./modeChannel";

describe("the flight mode switch", () => {
  it("has Rover's own parameter names", () => {
    expect(modeParams("rover")).toEqual({ prefix: "MODE", chParam: "MODE_CH" });
    expect(modeParams("boat").chParam).toBe("MODE_CH");
    expect(modeParams("copter")).toEqual({ prefix: "FLTMODE", chParam: "FLTMODE_CH" });
    expect(modeParams("sub").prefix).toBeNull();
  });
  it("can be off or on any channel the vehicle type takes", () => {
    expect(modeChannels("copter")).toEqual([0, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    for (const cls of ["plane", "rover", "boat"]) expect(modeChannels(cls)).toEqual(Array.from({ length: 17 }, (_, i) => i));
  });
});
