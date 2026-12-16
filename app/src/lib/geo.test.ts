import { describe, expect, it } from "vitest";
import { bearingDeg, distanceM, fmtDistance } from "./geo";

describe("geo", () => {
  it("bearing to the east is 90", () => {
    expect(bearingDeg(0, 0, 0, 1)).toBeCloseTo(90, 5);
  });
  it("Oslo to Bergen is about 305 km", () => {
    expect(Math.abs(distanceM(59.9139, 10.7522, 60.3913, 5.3221) - 305000)).toBeLessThan(5000);
  });
  it("formats distances", () => {
    expect(fmtDistance(12.4)).toBe("12 m");
    expect(fmtDistance(1530)).toBe("1.53 km");
  });
});
