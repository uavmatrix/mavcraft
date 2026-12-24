import { describe, expect, it } from "vitest";
import { modeChannels, modeParams, switchModes } from "./modeChannel";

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

  describe("the modes a position can hold", () => {
    const modes = [{ custom_mode: 0, name: "MANUAL" }];
    const names = (...a: Parameters<typeof switchModes>) => switchModes(...a).map((m) => m.name);
    const autoland = { AUTOLAND_WP_ALT: { value: 55 } };

    it("has Autoland on a plane whose firmware has it", () => {
      expect(names("plane", modes, autoland, 0)).toEqual(["MANUAL", "AUTOLAND"]);
      expect(names("plane", modes, {}, 0)).toEqual(["MANUAL"]);
      expect(names("copter", modes, {}, 0)).toEqual(["MANUAL"]);
    });
    it("leaves Autoland out on a QuadPlane, which refuses it", () => {
      expect(names("plane", modes, { ...autoland, Q_ENABLE: { value: 1 } }, 0)).toEqual(["MANUAL"]);
      expect(names("plane", modes, { ...autoland, Q_ENABLE: { value: 0 } }, 0)).toEqual(["MANUAL", "AUTOLAND"]);
    });
    it("names the one that is set, also when it is not offered", () => {
      expect(names("plane", modes, {}, 26)).toEqual(["MANUAL", "AUTOLAND"]);
      expect(names("copter", modes, {}, 28)).toEqual(["MANUAL", "TURTLE"]);
      expect(names("rover", modes, {}, 26)).toEqual(["MANUAL"]);
    });
  });
});
