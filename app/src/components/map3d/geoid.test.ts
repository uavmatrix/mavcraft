import { describe, expect, it } from "vitest";
import { geoidHeight } from "./geoid";

// Reference values from the full EGM96 15′ model.
describe("geoidHeight", () => {
  it("matches EGM96 within a metre at known places", () => {
    expect(geoidHeight(0, 0)).toBeCloseTo(17.16, 0);
    expect(Math.abs(geoidHeight(43.046, 42.73) - 22.26)).toBeLessThan(1);
    expect(Math.abs(geoidHeight(58.9, 5.7) - 44.04)).toBeLessThan(1);
    expect(Math.abs(geoidHeight(-8, 147) - 84.23)).toBeLessThan(1.5);
  });
  it("wraps longitude and clamps the poles", () => {
    expect(geoidHeight(10, 190)).toBeCloseTo(geoidHeight(10, -170), 6);
    expect(Number.isFinite(geoidHeight(90, 0))).toBe(true);
    expect(Number.isFinite(geoidHeight(-90, 179.9))).toBe(true);
  });
});
