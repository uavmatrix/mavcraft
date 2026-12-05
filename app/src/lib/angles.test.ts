import { describe, expect, it } from "vitest";
import { approachDeg360, approachRad, unwrapDeg, wrap180, wrapPi } from "./angles";

const deg = (d: number) => (d * Math.PI) / 180;

describe("angle wrapping", () => {
  it("wraps degrees and radians", () => {
    expect(wrap180(190)).toBe(-170);
    expect(wrap180(-190)).toBe(170);
    expect(wrap180(540)).toBe(-180);
    expect(wrapPi(deg(190))).toBeCloseTo(deg(-170));
    expect(wrapPi(deg(-190))).toBeCloseTo(deg(170));
  });

  it("smooths roll the short way across ±180° (board turned upside down)", () => {
    let r = deg(179);
    const path: number[] = [];
    for (let i = 0; i < 30; i++) {
      r = approachRad(r, deg(-179), 0.3);
      path.push(Math.abs(r));
    }
    // Never swings back through level: every step stays near ±180°.
    for (const a of path) expect(a).toBeGreaterThan(deg(178));
    expect(r).toBeCloseTo(deg(-179), 3);
  });

  it("still smooths ordinary roll linearly", () => {
    expect(approachRad(deg(10), deg(20), 0.5)).toBeCloseTo(deg(15));
  });

  it("smooths heading through north the short way", () => {
    expect(approachDeg360(359, 1, 0.5)).toBeCloseTo(0);
    expect(approachDeg360(1, 359, 0.5)).toBeCloseTo(0);
    expect(approachDeg360(350, 10, 0.25)).toBeCloseTo(355);
  });

  it("unwraps CSS rotations so transitions take the short way", () => {
    expect(unwrapDeg(359, 1)).toBe(361);
    expect(unwrapDeg(361, 350)).toBe(350);
    expect(unwrapDeg(-5, 355)).toBe(-5);
    expect(unwrapDeg(720, 10)).toBe(730);
  });
});
