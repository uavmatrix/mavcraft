import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { computeProfile } from "./terrainProfile";
import { legClearance, lowLegAt, lowestClearance, lowSamples, obstacles, samplesKey, topsFor } from "./clearance";

const it_ = (command: number, frame: number, x: number, y: number, z: number): MissionItem => ({ seq: 0, frame, command, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z });
const home = it_(16, 0, 60, 10, 0);
const takeoff = it_(22, 3, 0, 0, 30);
const wp = (lon: number, z: number, frame = 3) => it_(16, frame, 60, lon, z);
const flat = async () => 100;
// A ridge 80 m high around lon 10.003.
const ridge = async (_lat: number, lon: number) => 100 + Math.max(0, 80 - Math.abs(lon - 10.003) * 80_000);

/** Clearance along the leg after applying a fix. */
async function minClearanceAfter(items: MissionItem[], fix: { seq: number; z: number }, min: number, elev: (lat: number, lon: number) => Promise<number>) {
  const next = items.map((x, i) => (i === fix.seq ? { ...x, z: fix.z } : x));
  const p = (await computeProfile(next, min, elev))!;
  return legClearance(p, null, min, (s) => next[s].z);
}

describe("clearance", () => {
  it("is clear over flat ground", async () => {
    const items = [home, takeoff, wp(10.002, 40), wp(10.004, 40)];
    const p = (await computeProfile(items, 30, flat))!;
    expect(legClearance(p, null, 30, (s) => items[s].z)).toEqual([]);
  });

  it("flags the leg over a ridge and the raise that clears it", async () => {
    const items = [home, takeoff, wp(10.002, 60), wp(10.004, 60)];
    const p = (await computeProfile(items, 30, ridge))!;
    const legs = legClearance(p, null, 30, (s) => items[s].z);
    expect(legs.map((l) => l.seq)).toEqual([3]);
    expect(legs[0].fromSeq).toBe(2);
    expect(legs[0].by).toBe("terrain");
    expect(legs[0].clearance).toBeLessThan(30);
    expect(legs[0].fix).not.toBeNull();
    expect(legs[0].fix!.z).toBeGreaterThan(60);
    // After the fix nothing on that leg is under the minimum.
    expect((await minClearanceAfter(items, legs[0].fix!, 30, ridge)).filter((l) => l.seq === 3)).toEqual([]);
  });

  it("counts buildings on top of the ground", async () => {
    const items = [home, takeoff, wp(10.002, 40), wp(10.004, 40)];
    const p = (await computeProfile(items, 30, flat))!;
    // A 25 m building halfway along the last leg.
    const tops = p.samples.map((s) => (s.to === 3 && Math.abs(s.lon - 10.003) < 0.0002 ? 125 : null));
    const o = obstacles(p, tops);
    expect(o.by.includes("building")).toBe(true);
    expect(lowSamples(p, tops, 30).some(Boolean)).toBe(true);
    const legs = legClearance(p, tops, 30, (s) => items[s].z);
    expect(legs).toHaveLength(1);
    expect(legs[0].by).toBe("building");
    expect(legs[0].clearance).toBeCloseTo(15, 0);
    // The building spans the middle fifth of the leg: one end goes up about 30 to 40 m.
    expect(legs[0].fix!.z).toBeGreaterThanOrEqual(70);
    expect(legs[0].fix!.z).toBeLessThanOrEqual(80);
  });

  it("a package drop is flown to and left at the height before it", async () => {
    // NAV_PAYLOAD_PLACE is written with height 0, which the vehicle doesn't use.
    const items = [home, takeoff, wp(10.002, 40), it_(94, 3, 60, 10.004, 0), wp(10.006, 40)];
    const p = (await computeProfile(items, 30, flat))!;
    expect(p.vertices.map((v) => v.amsl)).toEqual([100, 130, 140, 140, 140]);
    expect(legClearance(p, null, 30, (s) => items[s].z)).toEqual([]);
  });

  it("flies level to a package drop after a terrain-following waypoint", async () => {
    // Ground climbing 10 m per 0.001 degrees east of 10.0.
    const slope = async (_lat: number, lon: number) => 100 + Math.max(0, lon - 10) * 10_000;
    const items = [home, takeoff, wp(10.002, 50, 10), it_(94, 3, 60, 10.004, 0), wp(10.006, 50, 10)];
    const p = (await computeProfile(items, 20, slope))!;
    expect(p.vertices.map((v) => Math.round(v.amsl!))).toEqual([100, 130, 170, 170, 210]);
    const into = p.planned.filter((_, i) => p.samples[i].to === 3);
    expect(into.length).toBeGreaterThan(2);
    for (const h of into) expect(h).toBeCloseTo(170);
    // On from the drop, 30 m above the ground there, back up to 50 m.
    const on = p.planned.filter((_, i) => p.samples[i].to === 4);
    expect(on[0]!).toBeGreaterThan(170);
    expect(on[0]!).toBeLessThan(180);
    expect(on[on.length - 1]).toBeCloseTo(210);
  });

  it("raises the waypoint before a package drop, never the drop itself", async () => {
    const items = [home, takeoff, wp(10.002, 60), it_(94, 3, 60, 10.004, 0), wp(10.006, 90)];
    const p = (await computeProfile(items, 30, ridge))!;
    const legs = legClearance(p, null, 30, (s) => items[s].z);
    expect(legs.map((l) => [l.seq, l.fix?.seq])).toEqual([[3, 2]]);
    expect((await minClearanceAfter(items, legs[0].fix!, 30, ridge)).filter((l) => l.seq === 3)).toEqual([]);
    // The ridge after the drop: the next waypoint is raised.
    const after = [home, takeoff, wp(9.998, 60), it_(94, 3, 60, 10.0015, 0), wp(10.005, 60)];
    const q = (await computeProfile(after, 30, ridge))!;
    expect(legClearance(q, null, 30, (s) => after[s].z).map((l) => [l.seq, l.fix?.seq])).toEqual([[4, 4]]);
  });

  it("does not warn on the way down to a VTOL landing", async () => {
    const items = [home, it_(84, 3, 0, 0, 30), wp(10.002, 40), it_(85, 3, 60, 10.004, 0)];
    const p = (await computeProfile(items, 30, flat))!;
    expect(legClearance(p, null, 30, (s) => items[s].z)).toEqual([]);
    expect(p.warnings).toEqual([]);
  });

  it("does not raise a landing that a waypoint follows", async () => {
    const items = [home, takeoff, wp(10.002, 40), it_(21, 3, 60, 10.004, 0), wp(10.006, 40)];
    const p = (await computeProfile(items, 30, flat))!;
    const legs = legClearance(p, null, 30, (s) => items[s].z);
    // Still said to be low, but the land item keeps its altitude.
    expect(legs.map((l) => [l.seq, l.fromSeq, l.fix])).toEqual([[4, 3, null]]);
    // Nor when a package is placed next, which is flown to at the land item's altitude.
    const place = [home, takeoff, wp(10.002, 40), it_(21, 3, 60, 10.004, 0), it_(94, 3, 60, 10.006, 0)];
    const q = (await computeProfile(place, 30, flat))!;
    expect(legClearance(q, null, 30, (s) => place[s].z).map((l) => [l.seq, l.fix])).toEqual([[4, null]]);
  });

  it("does not raise home", async () => {
    const items = [home, wp(10.004, 40)];
    const p = (await computeProfile(items, 30, ridge))!;
    const legs = legClearance(p, null, 30, (s) => items[s].z);
    // The climb out of home is not checked at all.
    expect(legs).toEqual([]);
  });

  it("never offers a one-end raise that leaves the other end too low", async () => {
    // Both ends of the last leg sit 10 m over flat ground.
    const items = [home, takeoff, wp(10.002, 10), wp(10.004, 10)];
    const p = (await computeProfile(items, 30, flat))!;
    const legs = legClearance(p, null, 30, (s) => items[s].z);
    const last = legs.find((l) => l.seq === 3)!;
    expect(last).toBeDefined();
    expect(last.fix).toBeNull();
  });

  it("ties building tops to the samples they were measured at", async () => {
    const a = (await computeProfile([home, takeoff, wp(10.002, 40)], 30, flat))!;
    const b = (await computeProfile([home, takeoff, wp(10.0021, 40)], 30, flat))!;
    const st = { key: samplesKey(a.samples), surface: "osm#1", tops: a.samples.map(() => 1) };
    expect(topsFor(a, st, "osm")).not.toBeNull();
    expect(topsFor(b, st, "osm")).toBeNull();
    expect(topsFor(null, st, "osm")).toBeNull();
    // Measured on another source, or buildings turned off: not used.
    expect(topsFor(a, st, "google")).toBeNull();
    expect(topsFor(a, st, "none")).toBeNull();
  });
});

describe("the leg a jump flies back", () => {
  // Round the ridge on the way out, straight over it on the way back.
  const at = (lat: number, lon: number, z: number) => ({ ...wp(lon, z), x: lat });
  const hill = async (lat: number, lon: number) => 100 + (Math.abs(lat - 60) < 0.0005 && Math.abs(lon - 10.003) < 0.001 ? 60 : 0);
  const plan = [home, takeoff, wp(10.001, 50), at(60.002, 10.001, 50), at(60.002, 10.005, 50), wp(10.005, 50)];
  const jump = { ...it_(177, 2, 0, 0, 0), param1: 2, param2: 3 };

  it("is checked against the ground like any other", async () => {
    expect(legClearance((await computeProfile(plan, 20, hill))!, null, 20, () => 50)).toEqual([]);
    const p = (await computeProfile([...plan, jump], 20, hill))!;
    const [low, ...more] = legClearance(p, null, 20, () => 50);
    expect(more).toEqual([]);
    expect(low).toMatchObject({ fromSeq: 5, seq: 2, jump: true, by: "terrain" });
    expect(low.clearance).toBeCloseTo(-10);
    expect(low.fix).not.toBeNull();
    expect(lowestClearance(p, null)).toBeCloseTo(-10);
    // The route itself is as long as before.
    expect(p.total).toBe((await computeProfile(plan, 20, hill))!.total);
  });

  it("starts or ends at a delivery at the height flown there", async () => {
    // Row 5: a payload place, flown to at the height before it (90 m), its own altitude unused.
    const place = it_(94, 3, 60, 10.005, 5);
    const from = [...plan.slice(0, 4), at(60.002, 10.005, 90), place, jump];
    const [leg] = (await computeProfile(from, 20, hill))!.jumps!;
    expect([leg.planned[0], leg.planned.at(-1)]).toEqual([190, 150]);
    expect(legClearance((await computeProfile(from, 50, hill))!, null, 50, () => 50).filter((l) => l.jump).map((l) => l.fix?.seq)).toEqual([2]);
    // And to one: at the height this leg starts, so only its start can be raised.
    const to = [home, takeoff, it_(94, 3, 60, 10.001, 5), ...plan.slice(3), jump];
    const p = (await computeProfile(to, 20, hill))!;
    expect(p.jumps![0].planned.at(-1)).toBe(150);
    expect(legClearance(p, null, 20, () => 50).filter((l) => l.jump).map((l) => l.fix?.seq)).toEqual([5]);
  });

  it("gives way to the route's own leg on a row both lead to", () => {
    const leg = { seq: 2, fromSeq: 1, clearance: 5, d: 0, lat: 0, lon: 0, by: "terrain" as const, fix: null };
    expect(lowLegAt([leg, { ...leg, fromSeq: 5, jump: true }], 2)).toBe(leg);
  });
});
