import { describe, expect, it } from "vitest";
import { ACFLY_CONFIG_BITS, ACFLY_SWITCH_MODES, acflyVoltOff, autopilotLabel, firmwareKey, setBit } from "./acfly";

describe("acfly", () => {
  it("switches one bit and keeps the rest, unsigned", () => {
    expect(setBit(256, 9, true)).toBe(768);
    expect(setBit(768, 8, false)).toBe(512);
    expect(setBit(0, 24, true)).toBe(16777216);
    expect(setBit(0xffffffff, 31, false)).toBe(0x7fffffff);
    expect(setBit(0, 31, true)).toBe(0x80000000);
  });

  it("matches the core's tables", () => {
    // crates/mavcraft-core/src/acfly.rs SWITCH_MODES and CONFIG_BITS.
    expect(ACFLY_SWITCH_MODES.map((m) => m.v).sort((a, b) => a - b)).toEqual([1, 2, 3, 5, 6, 7, 8, 11, 12, 13, 16, 22, 23, 24, 36]);
    expect(ACFLY_CONFIG_BITS.map((b) => b.bit).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 6, 8, 9, 10, 11, 12, 24]);
  });

  it("low-battery voltages of 5 V or less are off", () => {
    expect(acflyVoltOff(0)).toBe(true);
    expect(acflyVoltOff(5)).toBe(true);
    expect(acflyVoltOff(21.6)).toBe(false);
  });

  it("names the autopilot", () => {
    expect(autopilotLabel("px4", "acfly")).toBe("ACFLY");
    expect(autopilotLabel("px4", "stock")).toBe("PX4");
    expect(autopilotLabel("px4", undefined)).toBe("PX4");
    expect(autopilotLabel("ardupilot", "acfly")).toBe("ArduPilot");
    expect(autopilotLabel(null, null)).toBe("—");
    expect(firmwareKey("px4", "acfly")).toBe("acfly");
    expect(firmwareKey("ardupilot", "acfly")).toBe("ardupilot");
    expect(firmwareKey(null, undefined)).toBe("generic");
  });
});
