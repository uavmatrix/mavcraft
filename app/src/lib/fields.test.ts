import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { level } from "./fields";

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
  it("guess a starting range", async () => {
    const { guessRange } = await import("./fields");
    expect(guessRange(1500)).toEqual({ min: 1000, max: 2000 });
    expect(guessRange(0.3)).toEqual({ min: 0, max: 1 });
    expect(guessRange(-7)).toEqual({ min: -20, max: 20 });
    expect(guessRange(0)).toEqual({ min: 0, max: 100 });
    expect(guessRange(NaN)).toEqual({ min: 0, max: 100 });
  });
});
