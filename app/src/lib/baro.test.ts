import { describe, expect, it } from "vitest";
import { baroAltitude, driftOffset, qnhToHpa, STD_HPA, validQnh } from "./baro";

describe("baro altitude", () => {
  it("matches the standard atmosphere", () => {
    expect(baroAltitude(STD_HPA)).toBeCloseTo(0, 6);
    // ISA: 1000 m is 898.75 hPa, 3000 m is 701.1 hPa.
    expect(baroAltitude(898.75)).toBeCloseTo(1000, -0.5);
    expect(baroAltitude(701.1)).toBeCloseTo(3000, -1);
    expect(baroAltitude(0)).toBeNaN();
  });

  it("uses the QNH as the sea-level reference", () => {
    // Near the ground one hPa is about 8.4 m.
    const h = baroAltitude(1000, 1020) - baroAltitude(1000, STD_HPA);
    expect(h).toBeGreaterThan(55);
    expect(h).toBeLessThan(62);
  });

  it("corrects drift: pressure falling 3 hPa makes the baro read ~25 m high", () => {
    const off = driftOffset(990, 1015, 1012);
    expect(off).toBeLessThan(-22);
    expect(off).toBeGreaterThan(-28);
    expect(driftOffset(990, 1015, 1015)).toBeCloseTo(0, 6);
  });

  it("checks and converts QNH input", () => {
    expect(validQnh(1013)).toBe(true);
    expect(validQnh(29.92)).toBe(false);
    expect(validQnh(1200)).toBe(false);
    expect(qnhToHpa(29.92)).toBeCloseTo(1013.2, 1);
    expect(qnhToHpa(1013)).toBe(1013);
  });
});
