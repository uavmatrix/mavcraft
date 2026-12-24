import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { field, level, roundEnd } from "./fields";
import { UNIT_PRESETS, useUnits } from "./units";

const tt = ((k: string) => `T:${k}`) as unknown as TFunction;

describe("gadget thresholds", () => {
  it("high is bad", () => {
    expect(level(10, "high", 28, 34)).toBe("ok");
    expect(level(30, "high", 28, 34)).toBe("warn");
    expect(level(40, "high", 28, 34)).toBe("crit");
  });
  it("low is bad", () => {
    expect(level(50, "low", 30, 15)).toBe("ok");
    expect(level(20, "low", 30, 15)).toBe("warn");
    expect(level(10, "low", 30, 15)).toBe("crit");
  });
  it("both directions", () => {
    expect(level(-40, "both", 35, 45)).toBe("warn");
    expect(level(50, "both", 35, 45)).toBe("crit");
    expect(level(NaN, "both", 35, 45)).toBe("ok");
  });
});

describe("raw MAVLink fields", () => {
  it("are fields keyed by message and name", async () => {
    const { field, fieldLabel, mavValues } = await import("./fields");
    const f = field("mav:SERVO_OUTPUT_RAW.servo3_raw");
    expect(f.key).toBe("mav:SERVO_OUTPUT_RAW.servo3_raw");
    expect(field("mav:SERVO_OUTPUT_RAW.servo3_raw")).toBe(f);
    expect(f.bad).toBe("none");
    expect(f.get(null as never)).toBeNaN();
    mavValues.set(f.key, 1500);
    expect(f.get(null as never)).toBe(1500);
    expect(fieldLabel(tt, f.key)).toBe("SERVO_OUTPUT_RAW.servo3_raw");
    expect(fieldLabel(tt, "airspeed")).toBe("T:field.airspeed");
    expect(field("bogus").key).toBe("airspeed");
  });
  it("names, scales and converts raw fields it knows", async () => {
    const { field, fieldLabel, mavValues, rawToDisplay, hasName } = await import("./fields");
    const k = "mav:BATTERY_STATUS#2.voltages[3]";
    const f = field(k);
    expect(f.unit).toBe("V");
    expect(fieldLabel(tt, k)).toBe("T:status.f.cell");
    mavValues.set(k, 3912);
    expect(f.get(null as never)).toBeCloseTo(3.912);
    mavValues.set(k, 65535);
    expect(f.get(null as never)).toBeNaN();
    expect(rawToDisplay(k, 4100)).toBeCloseTo(4.1);
    expect(hasName(k)).toBe(true);
    expect(hasName("mav:FOO.bar")).toBe(false);
  });
  it("format by magnitude", async () => {
    const { fmtValue } = await import("./fields");
    expect(fmtValue(1500, -1)).toBe("1500");
    expect(fmtValue(12.3456, -1)).toBe("12.35");
    expect(fmtValue(0.012345, -1)).toBe("0.0123");
    expect(fmtValue(1234.5, -1)).toBe("1235");
    expect(fmtValue(NaN, -1)).toBe("—");
    expect(fmtValue(3.14159, 1)).toBe("3.1");
  });
  it("never shows a compass angle as 360", async () => {
    const { fmtValue } = await import("./fields");
    expect(fmtValue(359.7, 0, true)).toBe("0");
    expect(fmtValue(359.97, 1, true)).toBe("0.0");
    expect(fmtValue(359.4, 0, true)).toBe("359");
    // Any other value keeps its 360.
    expect(fmtValue(359.7, 0)).toBe("360");
  });
  it("guess a starting range", async () => {
    const { guessRange } = await import("./fields");
    expect(guessRange(1500)).toEqual({ min: 1000, max: 2000 });
    expect(guessRange(0.3)).toEqual({ min: 0, max: 1 });
    expect(guessRange(-7)).toEqual({ min: -20, max: 20 });
    expect(guessRange(0)).toEqual({ min: 0, max: 100 });
    expect(guessRange(NaN)).toEqual({ min: 0, max: 100 });
  });

  it("starts a raw field's scale in the unit it is shown in", async () => {
    const { startRange } = await import("./fields");
    const cell = "mav:BATTERY_STATUS.voltages[0]"; // mV, shown in V
    expect(startRange(cell, 4100)).toEqual({ min: undefined, max: undefined }); // its own 3 to 4.4 V
    expect(startRange(cell, 15300)).toEqual({ min: 0, max: 50 }); // a whole pack
    expect(startRange("mav:BATTERY_STATUS.battery_remaining", 80)).toEqual({ min: undefined, max: undefined });
    expect(startRange("mav:SOMETHING.raw", 15300)).toEqual({ min: 0, max: 50000 });
  });
});

describe("scale ends in other units", () => {
  it("round out to a round number", () => {
    expect(roundEnd(1968.5, "max")).toBe(2000);
    expect(roundEnd(-1968.5, "min")).toBe(-2000);
    expect(roundEnd(492.1, "max")).toBe(500);
    expect(roundEnd(77.75, "max")).toBe(80);
    expect(roundEnd(144, "max")).toBe(150);
    expect(roundEnd(100.0000001, "max")).toBe(100);
    expect(roundEnd(0, "min")).toBe(0);
    // Bottom ends go down, so the scale only grows: 0 °C = 32 °F starts at 30, 14 °F at 12.
    expect(roundEnd(32, "min")).toBe(30);
    expect(roundEnd(14, "min")).toBe(12);
    expect(roundEnd(-4, "max")).toBe(-4);
    expect(roundEnd(-4.4, "max")).toBe(-4);
  });

  it("give a climb gauge in ft/min a ±2000 scale, and leave metric as set", () => {
    useUnits.setState(UNIT_PRESETS.imperial);
    try {
      const f = field("climb");
      expect([f.min, f.max, f.unit]).toEqual([-2000, 2000, "ft/min"]);
      expect(field("alt_rel").max).toBe(500);
      // Fahrenheit: the bottom never moves up past the converted one.
      const bt = field("battery_temp");
      expect(bt.unit).toBe("°F");
      expect(bt.min).toBeLessThanOrEqual(14);
    } finally {
      useUnits.setState(UNIT_PRESETS.metric);
    }
    expect([field("climb").min, field("climb").max]).toEqual([-10, 10]);
  });
});
