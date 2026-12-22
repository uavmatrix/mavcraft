import { describe, expect, it } from "vitest";
import { heightChart, niceStep, ticksFor } from "./heightChart";
import { buildProfile, raiseRow, routeVertices, sampleRoute } from "./terrainProfile";
import { legClearance } from "./clearance";
import type { MissionItem } from "./core";

const it3 = (seq: number, x: number, z: number, o: Partial<MissionItem> = {}): MissionItem => ({ seq, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x, y: 7, z, ...o });
/** Home, then three waypoints going north, over a hill in the middle of the second leg. */
const items = [it3(0, 60, 100, { frame: 0 }), it3(1, 60.01, 100), it3(2, 60.02, 100), it3(3, 60.03, 100)];
const hill = (lat: number) => 100 + 85 * Math.exp(-(((lat - 60.015) / 0.0015) ** 2));
const profile = (its = items) => {
  const v = routeVertices(its);
  const s = sampleRoute(v, 30);
  return buildProfile(v, s, s.map((x) => hill(x.lat)), v.map((x) => hill(x.lat)), 20);
};
const opts = { w: 800, h: 240, pad: { l: 40, r: 20, t: 20, b: 20 }, frame: "rel" as const, minClearance: 20, tops: null, markW: 20 };

describe("raiseRow", () => {
  it("draws the same as computing the profile with the row raised", () => {
    const got = raiseRow(profile(), 2, 40);
    const want = profile(items.map((x) => (x.seq === 2 ? { ...x, z: 140 } : x)));
    got.planned.forEach((a, i) => expect(a).toBeCloseTo(want.planned[i]!, 6));
    expect(got.vertices[2].amsl).toBeCloseTo(want.vertices[2].amsl!, 6);
  });
  it("takes rows that keep the height before them along", () => {
    // A camera-position style row: a waypoint flown to at the height before it.
    const p = profile();
    const held = { ...p, vertices: p.vertices.map((v) => (v.seq === 2 ? { ...v, holds: true } : v)) };
    const up = raiseRow(held, 1, 10);
    expect(up.vertices[2].amsl! - p.vertices[2].amsl!).toBeCloseTo(10);
    expect(up.vertices[3].amsl).toBe(p.vertices[3].amsl);
  });
  it("moves the start of the route too, when no home is set", () => {
    const at = (z: number) => profile([it3(0, 0, 0, { frame: 0, y: 0 }), it3(1, 60.01, z, { frame: 0 }), it3(2, 60.02, 200, { frame: 0 })]);
    const got = raiseRow(at(200), 1, 40);
    at(240).planned.forEach((a, i) => expect(got.planned[i]).toBeCloseTo(a!, 6));
  });
  it("is the profile itself when nothing moves", () => {
    const p = profile();
    expect(raiseRow(p, 2, 0)).toBe(p);
    expect(raiseRow(p, 99, 5)).toBe(p);
  });
});

describe("heightChart", () => {
  it("puts the route over the ground and marks the low stretch over the hill", () => {
    const p = profile();
    const c = heightChart(p, opts)!;
    expect(c.sy(100)).toBeLessThan(c.sy(0));
    expect(c.marks.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(c.marks.every((m) => Math.abs(m.y! - c.sy(100)) < 0.01)).toBe(true);
    expect(c.low).toHaveLength(1);
    expect(c.low[0].hits).toBe(false);
  });
  it("tells going into the ground from coming close", () => {
    const deep = profile(items.map((x) => (x.seq === 1 || x.seq === 2 ? { ...x, z: 60 } : x)));
    expect(heightChart(deep, opts)!.low[0].hits).toBe(true);
  });
  it("has no low stretch left after the suggested raise", () => {
    const p = profile();
    const fix = legClearance(p, null, 20, (seq) => items[seq].z)[0].fix!;
    const c = heightChart(raiseRow(p, fix.seq, fix.z - items[fix.seq].z), opts)!;
    expect(c.low).toHaveLength(0);
  });
  it("keeps the scale it is given while a point is dragged", () => {
    const p = profile();
    const c = heightChart(p, opts)!;
    const d = heightChart(raiseRow(p, 2, 5), { ...opts, range: { lo: c.lo, hi: c.hi } })!;
    expect(d.lo).toBe(c.lo);
    expect(d.hi).toBe(c.hi);
  });
  it("shrinks discs that would overlap to dots", () => {
    const c = heightChart(profile(), { ...opts, markW: 400 })!;
    expect(c.marks.map((m) => m.small)).toEqual([false, true, false]);
  });
  it("draws nothing for a route with no length", () => {
    expect(heightChart(profile([items[0], it3(1, 60, 50)]), opts)).toBeNull();
  });
});

describe("ticks", () => {
  it("are round in the unit shown", () => {
    expect(niceStep(37)).toBe(50);
    expect(ticksFor(0, 100, 4)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(ticksFor(0, 100, 3, 0.3048).map((m) => Math.round(m / 0.3048))).toEqual([0, 100, 200, 300]);
  });
});
