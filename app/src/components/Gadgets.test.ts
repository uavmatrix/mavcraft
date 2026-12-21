import { describe, expect, it } from "vitest";
import { minSpan, traceSource } from "./Gadgets";

describe("graph gadget auto scale", () => {
  it("doesn't zoom in past the value's precision", () => {
    // Hover noise on a climb rate shown with one decimal: at least 0.1 per tick.
    const [lo, hi] = minSpan(-0.0003, 0.0001, 1, 4);
    expect(hi - lo).toBeCloseTo(0.4, 9);
    expect((lo + hi) / 2).toBeCloseTo(-0.0001, 9);
  });
  it("keeps a range that is already wide enough", () => {
    expect(minSpan(-2, 3, 1, 4)).toEqual([-2, 3]);
  });
  it("keeps the ends the gadget fixes", () => {
    expect(minSpan(0, 0.01, 1, 4, true)).toEqual([0, 0.4]);
    const [lo, hi] = minSpan(0.99, 1, 1, 4, false, true);
    expect(hi).toBe(1);
    expect(lo).toBeCloseTo(0.6, 9);
    expect(minSpan(0, 0.01, 1, 4, true, true)).toEqual([0, 0.01]);
  });
  it("leaves raw fields alone", () => {
    expect(minSpan(1, 1.0001, -1, 4)).toEqual([1, 1.0001]);
  });
});

describe("graph gadget samples", () => {
  const f = (key: string, unit: string) => ({ key, unit });
  it("stay on one trace only while they are the same value, unit and vehicle", () => {
    const now = traceSource(f("alt_rel", "m"), 1);
    expect(traceSource(f("alt_rel", "m"), 1)).toBe(now);
    expect(traceSource(f("alt_rel", "ft"), 1)).not.toBe(now);
    expect(traceSource(f("groundspeed", "m/s"), 1)).not.toBe(now);
    expect(traceSource(f("alt_rel", "m"), 2)).not.toBe(now);
  });
});
