import { describe, expect, it } from "vitest";
import { UNIT_PRESETS, fieldText, fixed, signedFixed, fmtAlt, fmtDist, fmtNum, fromDisplay, presetOf, toDisplay, unitOf } from "./units";

const M = UNIT_PRESETS.metric;
const I = UNIT_PRESETS.imperial;
const A = UNIT_PRESETS.aviation;

describe("units", () => {
  it("never shows a negative zero", () => {
    expect(fmtNum("alt", -0.006, 0, M)).toBe("0");
    expect(fmtNum("vspeed", -0.04, 1, M)).toBe("0.0");
    expect(fmtNum("alt", -0.06, 1, M)).toBe("-0.1");
    expect(fixed(-0.0001, 2)).toBe("0.00");
    expect(fixed(-1.5, 0)).toBe("-2");
  });

  it("signs only values that round above or below zero", () => {
    expect(signedFixed(0.3, 0)).toBe("0");
    expect(signedFixed(-0.3, 0)).toBe("0");
    expect(signedFixed(0.04, 1)).toBe("0.0");
    expect(signedFixed(0.6, 0)).toBe("+1");
    expect(signedFixed(-2.25, 1)).toBe("-2.3");
  });

  it("converts both ways", () => {
    expect(toDisplay("alt", 100, I)).toBeCloseTo(328.084, 2);
    expect(fromDisplay("alt", 328.084, I)).toBeCloseTo(100, 3);
    expect(toDisplay("speed", 10, A)).toBeCloseTo(19.438, 2);
    expect(toDisplay("speed", 10, { ...M, speed: "km/h" })).toBeCloseTo(36);
    expect(toDisplay("vspeed", 1, A)).toBeCloseTo(196.85, 1);
    expect(toDisplay("temp", 20, I)).toBeCloseTo(68);
    expect(fromDisplay("temp", 68, I)).toBeCloseTo(20);
    expect(toDisplay("alt", 42, M)).toBe(42);
  });
  it("formats distances with a larger unit when far", () => {
    expect(fmtDist(250, M)).toBe("250 m");
    expect(fmtDist(1500, M)).toBe("1.50 km");
    expect(fmtDist(100, I)).toBe("328 ft");
    expect(fmtDist(3218.688, I)).toBe("2.00 mi");
    expect(fmtDist(NaN, M)).toBe("—");
    // Left of the line, a cross-track error is negative.
    expect(fmtDist(-0.3, M)).toBe("0 m");
    expect(fmtDist(-1500, M)).toBe("-1.50 km");
    expect(fmtDist(-0.1, I)).toBe("0 ft");
    expect(fmtDist(-3218.688, I)).toBe("-2.00 mi");
  });
  it("drops decimals for ft/min", () => {
    expect(fmtNum("vspeed", 1, 1, A)).toBe("197");
    expect(unitOf("vspeed", A)).toBe("ft/min");
  });
  it("names the matching preset", () => {
    expect(presetOf(A)).toBe("aviation");
    expect(presetOf({ ...M, speed: "kn" })).toBeNull();
  });
});

describe("fmtAlt", () => {
  it("shows a height in the chosen unit, whole from 10 up", () => {
    expect(fmtAlt(30, M)).toBe("30 m");
    expect(fmtAlt(30, I)).toBe("98 ft");
    expect(fmtAlt(30, A)).toBe("98 ft");
    expect(fmtAlt(2.5, M)).toBe("2.5 m");
    expect(fmtAlt(2, M)).toBe("2 m");
    expect(fmtAlt(1, I)).toBe("3.3 ft");
    expect(fmtAlt(NaN, M)).toBe("—");
  });
});

describe("fieldText", () => {
  it("is empty for a mission parameter that isn't set (QGroundControl's null yaw)", () => {
    expect(fieldText(null, 4)).toBe("");
    expect(fieldText(NaN, 4)).toBe("");
    expect(fieldText(0, 4)).toBe("0");
    expect(fieldText(12.5, 4)).toBe("12.5");
    expect(fieldText(47.39770001, 7)).toBe("47.3977");
  });
});
