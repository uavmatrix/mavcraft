import { describe, expect, it } from "vitest";
import { approachDeg360, approachRad, unwrapDeg, wrap180, wrap360, wrapCrossing, wrapPi, isCompassLogField, logWrapCrossing, compassTurn, wrapCompassSeries, turnWrapCrossing } from "./angles";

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

  it("shows a compass heading 0..360 whatever the autopilot sends", () => {
    expect(wrap360(-170)).toBe(190);
    expect(wrap360(-180)).toBe(180);
    expect(wrap360(360)).toBe(0);
    expect(wrap360(725)).toBe(5);
    expect(wrap360(-1e-12)).toBeLessThan(360);
  });

  it("finds where a heading graph crosses north", () => {
    // 350 -> 10: leaves at the top halfway, comes back at the bottom.
    expect(wrapCrossing(350, 10)).toEqual({ frac: 0.5, out: 360, in: 0 });
    // 10 -> 350: leaves at the bottom a quarter of the way.
    expect(wrapCrossing(5, 345)).toEqual({ frac: 0.25, out: 0, in: 360 });
    // A real turn from 90 to 270 does not wrap.
    expect(wrapCrossing(90, 200)).toBeNull();
    expect(wrapCrossing(100, 120)).toBeNull();
    // At or near the boundary: straight lines, never NaN.
    expect(wrapCrossing(350, 360)).toBeNull();
    expect(wrapCrossing(360, 360)).toBeNull();
    expect(wrapCrossing(0, 0)).toBeNull();
    expect(wrapCrossing(90, 270)).toBeNull();
    expect(wrapCrossing(270, 90)).toBeNull();
    expect(wrapCrossing(360, 0)).toEqual({ frac: 0, out: 360, in: 0 });
    expect(wrapCrossing(0, 360)).toEqual({ frac: 0, out: 0, in: 360 });
    expect(wrapCrossing(359, 1)!.frac).toBeCloseTo(0.5);
    expect(wrapCrossing(85, 275)).toEqual({ frac: 0.5, out: 0, in: 360 });
  });

  it("knows which log fields are compass angles", () => {
    expect(isCompassLogField("Yaw")).toBe(true);
    expect(isCompassLogField("DesYaw")).toBe(true);
    expect(isCompassLogField("GCrs")).toBe(true);
    expect(isCompassLogField("Roll")).toBe(false);
    expect(isCompassLogField("YawRate")).toBe(false);
    // Radians (PX4 logs) never count as a wrap.
    expect(logWrapCrossing(3.1, -3.1)).toBeNull();
    expect(logWrapCrossing(358, 2)).not.toBeNull();
  });
});

describe("compass log series", () => {
  it("knows which fields and units wrap", () => {
    expect(compassTurn("heading", "deg")).toBe(360);
    expect(compassTurn("hdg", "cdeg")).toBe(36000);
    expect(compassTurn("cog", "cdeg")).toBe(36000);
    expect(compassTurn("yaw", "rad")).toBeNull();
    expect(compassTurn("roll", "deg")).toBeNull();
    expect(compassTurn("Yaw", null, [0.1, -3])).toBeNull();
    expect(compassTurn("Yaw", null, [10, 350])).toBe(360);
    expect(compassTurn("heading", null, [-119, 40])).toBe(360);
  });
  it("puts ±180 headings on 0..360", () => {
    expect(wrapCompassSeries([-119, 179, -180, 360, 0], 360)).toEqual([241, 179, 180, 0, 0]);
    const c = wrapCompassSeries([65535, -100], 36000);
    expect(c[0]).toBeNaN();
    expect(c[1]).toBe(35900);
  });
  it("breaks the line at north in either unit", () => {
    expect(turnWrapCrossing(350, 10, 360)).toEqual({ frac: 0.5, out: 360, in: 0 });
    expect(turnWrapCrossing(1000, 35000, 36000)).toEqual({ frac: 0.5, out: 0, in: 36000 });
    expect(turnWrapCrossing(90, 200, 360)).toBeNull();
  });
});
