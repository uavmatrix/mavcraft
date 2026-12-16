import { describe, expect, it } from "vitest";
import { newHudSmooth, stepHudSmooth } from "./hudSmooth";

const deg = (d: number) => (d * Math.PI) / 180;
const sample = { roll: deg(25), pitch: deg(-8), heading: 270, alt: 120, spd: 14 };

describe("HUD smoothing on mount", () => {
  // Regression: picking a video source or pressing Stop remounts the HUD. It
  // used to glide from level and north, so the horizon and heading tape swung.
  it("starts at the vehicle's attitude on the first frame, with no glide", () => {
    const sm = newHudSmooth();
    stepHudSmooth(sm, sample, 0.05);
    expect(sm.roll).toBeCloseTo(deg(25));
    expect(sm.pitch).toBeCloseTo(deg(-8));
    expect(sm.hdg).toBeCloseTo(270);
    expect(sm.alt).toBe(120);
    expect(sm.spd).toBe(14);
  });

  it("a remounted HUD shows the same attitude as the one it replaced", () => {
    const before = newHudSmooth();
    for (let i = 0; i < 200; i++) stepHudSmooth(before, sample, 0.3);
    const after = newHudSmooth();
    stepHudSmooth(after, sample, 0.05);
    expect(after.roll).toBeCloseTo(before.roll, 5);
    expect(after.pitch).toBeCloseTo(before.pitch, 5);
    expect(after.hdg).toBeCloseTo(before.hdg, 5);
  });

  it("glides after the first sample, the short way across north", () => {
    const sm = newHudSmooth();
    stepHudSmooth(sm, { ...sample, heading: 355 }, 0.3);
    stepHudSmooth(sm, { ...sample, heading: 5 }, 0.5);
    expect(sm.hdg).toBeCloseTo(0);
  });
});
