import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { live } from "./store";
import { buildProfile, computeProfile, inFrame, looksProfile, routeVertices, sampleRoute } from "./terrainProfile";

const it_ = (command: number, frame: number, x: number, y: number, z: number): MissionItem => ({ seq: 0, frame, command, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z });
const home = it_(16, 0, 60, 10, 0);
const takeoff = it_(22, 3, 0, 0, 30);
const wp = (lon: number, z: number, frame = 3) => it_(16, frame, 60, lon, z);

// Ground: 100 m at home, rising 1 m per 0.00001° east (about 0.56 m); a hill at lon 10.01 is 1100 m.
const slope = async (_lat: number, lon: number) => 100 + (lon - 10) * 100_000;
const flat = async () => 100;

describe("route", () => {
  it("puts a takeoff without position over the previous point", () => {
    const v = routeVertices([home, takeoff, wp(10.001, 50), it_(178, 2, 0, 0, 0), wp(10.002, 50)]);
    expect(v.map((x) => x.seq)).toEqual([0, 1, 2, 4]);
    expect(v[1].d).toBe(0);
    expect(v[2].d).toBeGreaterThan(50);
  });
  it("does the same for a VTOL takeoff", () => {
    const v = routeVertices([home, it_(84, 3, 0, 0, 30), wp(10.001, 50)]);
    expect(v.map((x) => x.seq)).toEqual([0, 1, 2]);
    expect(v[1].d).toBe(0);
  });
  it("samples every vertex and the spacing", () => {
    const v = routeVertices([home, wp(10.001, 50), wp(10.002, 50)]);
    const s = sampleRoute(v, 10);
    expect(s[0].d).toBe(0);
    expect(s[s.length - 1].d).toBeCloseTo(v[2].d, 6);
    expect(s.some((x) => Math.abs(x.d - v[1].d) < 1e-6)).toBe(true);
  });
});

describe("profile", () => {
  it("is clear over flat ground at 30 m relative", async () => {
    const p = (await computeProfile([home, takeoff, wp(10.002, 30), wp(10.004, 30)], 20, flat))!;
    expect(p.homeGround).toBe(100);
    expect(p.warnings).toEqual([]);
    expect(Math.max(...(p.planned as number[]))).toBe(130);
    const rel = inFrame(p, "rel");
    expect(rel.ground.every((g) => g === 0)).toBe(true);
    expect(rel.planned[rel.planned.length - 1]).toBe(30);
    expect(inFrame(p, "agl").planned[p.planned.length - 1]).toBe(30);
  });

  it("leaves a camera target out of the route, but knows where it is and the ground there", async () => {
    // An ROI on the ground, past a hill: flying to it would be far too low.
    const roi = it_(195, 3, 60, 10.02, 0);
    const p = (await computeProfile([home, takeoff, wp(10.002, 30), roi, wp(10.004, 30)], 20, async (_lat, lon) => (lon > 10.01 ? 140 : 100)))!;
    expect(p.vertices.map((v) => v.seq)).toEqual([0, 1, 2, 4]);
    expect(p.warnings).toEqual([]);
    expect(p.looks).toMatchObject([{ seq: 3, lat: 60, lon: 10.02, amsl: 100, ground: 140 }]);
  });

  it("a plan with only a camera target has no route, but its place is known", async () => {
    const items = [home, it_(195, 3, 60, 10.02, 5)];
    expect(await computeProfile(items, 20, flat)).toBeNull();
    const p = (await looksProfile(items, flat))!;
    expect(p.samples).toEqual([]);
    expect(p.looks).toMatchObject([{ seq: 1, lon: 10.02, amsl: 105, ground: 100 }]);
    expect(await looksProfile([home, wp(10.002, 30)], flat)).toBeNull();
  });

  it("planned with no drone: the first waypoint alone still has a pin", async () => {
    const items = [{ ...home, x: 0, y: 0 }, takeoff, wp(10.0004, 30)];
    expect(await computeProfile(items, 20, flat)).toBeNull();
    const p = (await looksProfile(items, flat))!;
    expect(p.vertices).toMatchObject([{ seq: 2, amsl: 130 }]);
    expect(p.samples).toHaveLength(1);
    expect([p.ground, p.planned, p.warnings]).toEqual([[100], [130], []]);
  });

  it("planned with no drone: measures from the ground at the first waypoint, and from the vehicle's home once known", async () => {
    // The ground rises 56 m from the first waypoint to the second.
    const items = [{ ...home, x: 0, y: 0 }, takeoff, wp(10.0004, 30), wp(10.001, 30)];
    const p = (await computeProfile(items, 20, slope))!;
    expect(p.homeGuessed).toBe(true);
    expect(p.vertices.map((v) => [v.seq, Math.round(v.amsl!)])).toEqual([[2, 170], [3, 170]]);
    expect(p.warnings.map((w) => w.seq)).toEqual([3]);
    live.t = { has_home: true, home_lat: 60, home_lon: 10, home_alt: 100 } as never;
    const q = (await computeProfile(items, 20, slope))!;
    live.t = null;
    expect(q.homeGuessed).toBe(false);
    expect(q.vertices.map((v) => [v.seq, Math.round(v.amsl!)])).toEqual([[0, 100], [1, 130], [2, 130], [3, 130]]);
  });

  it("warns on the leg that runs into a slope", async () => {
    // 30 m relative over ground climbing ~56 m per 0.0001°: the second leg hits it.
    const p = (await computeProfile([home, takeoff, wp(10.0001, 30), wp(10.001, 30)], 20, slope))!;
    expect(p.warnings.map((w) => w.seq)).toEqual([3]);
    expect(p.warnings[0].clearance).toBeLessThan(0);
  });

  it("follows terrain on terrain-frame legs and reads absolute altitudes as AMSL", async () => {
    const terr = (await computeProfile([home, takeoff, wp(10.0005, 30, 10), wp(10.001, 30, 10)], 20, slope))!;
    const last = terr.planned.length - 1;
    expect(terr.planned[last]! - terr.ground[last]!).toBeCloseTo(30, 6);
    expect(terr.warnings).toEqual([]);
    const abs = (await computeProfile([home, wp(10.001, 500, 0)], 20, flat))!;
    expect(abs.planned[abs.planned.length - 1]).toBe(500);
  });

  it("leaves out the descent into a landing and unknown ground", () => {
    const v = routeVertices([home, takeoff, wp(10.001, 30), it_(21, 3, 60, 10.002, 0)]);
    const s = sampleRoute(v, 20);
    const p = buildProfile(v, s, s.map(() => 100), v.map(() => 100), 20);
    expect(p.warnings).toEqual([]);
    // But not where the descent is under the ground: a rise 20 m high in its second half.
    const rise = buildProfile(v, s, s.map((x) => (x.to === 3 && x.d > (v[2].d + v[3].d) / 2 && x.d < v[3].d ? 120 : 100)), v.map(() => 100), 20);
    expect(rise.warnings.map((w) => w.seq)).toEqual([3]);
    expect(rise.warnings[0].clearance).toBeLessThan(-3);
    const none = buildProfile(v, s, s.map(() => null), v.map(() => null), 20);
    expect(none.planned.every((x) => x === null)).toBe(true);
    expect(none.warnings).toEqual([]);
  });

  it("needs two points", async () => {
    expect(await computeProfile([home], 20, flat)).toBeNull();
  });
});
