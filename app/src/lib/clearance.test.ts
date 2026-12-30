import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { computeProfile, firstGroundHit, landsLevel, raiseRow, returnFlight, routeVertices, withHighGround, type ReturnFlight } from "./terrainProfile";
import { useApp } from "./store";
import { useSurveyPrefs } from "./surveyState";
import { isUnder } from "./routePieces";
import { groundHits } from "../components/plan/TerrainCheck";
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

/** The way home of a copter with ArduPilot's defaults. */
const COPTER_RETURN: ReturnFlight = { alt: 15, slope: false };

describe("a submarine's plan", () => {
  // The ground heights over water are its surface: every depth is "in the ground".
  const dive = [home, wp(10.002, -10), wp(10.004, -10), it_(20, 2, 0, 0, 0)];
  const t = (cls: string) => ({ firmware: "ardupilot", class: cls }) as unknown as NonNullable<ReturnType<typeof useApp.getState>["t"]>;
  const connect = (cls: string | null) => useApp.setState({ vehicleSeen: !!cls, t: cls ? t(cls) : null });

  it("is not checked against the ground, and keeps its depths", async () => {
    connect("sub");
    try {
      const p = (await computeProfile(dive, 20, flat))!;
      expect(p.surface).toBe(true);
      expect(p.warnings).toEqual([]);
      expect(p.jumps).toBeUndefined();
      expect(p.planned.at(-1)).toBe(90);
      expect(legClearance(p, null, 20, (s) => dive[s].z)).toEqual([]);
      expect(p.samples.some((_, i) => isUnder(p, p.ground, p.samples.map(() => false), i))).toBe(false);
      expect(await firstGroundHit(dive, flat)).toBeNull();
      expect(await groundHits(dive)).toBe(0);
    } finally {
      connect(null);
    }
  });

  it("is still an error for a copter", async () => {
    connect("copter");
    try {
      expect(legClearance((await computeProfile(dive, 20, flat))!, null, 20, (s) => dive[s].z).length).toBeGreaterThan(0);
      expect(await firstGroundHit(dive, flat)).toMatchObject({ clearance: -10 });
    } finally {
      connect(null);
    }
  });
});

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

  it("sees a ridge between the samples of a long route", async () => {
    // 100 km there and back, sampled every 330 m; the ridge is 200 m across and rises 60 m over the route.
    const items = [home, takeoff, wp(10.9, 60), wp(10, 60)];
    const narrow = async (_lat: number, lon: number) => 100 + Math.max(0, 120 - Math.abs(lon - 10.3026) * 66_000);
    const p = (await computeProfile(items, 30, narrow, null))!;
    expect(p.samples.length).toBeLessThan(400);
    expect(Math.min(...p.samples.map((_, i) => p.planned[i]! - p.ground[i]!))).toBeLessThan(-45);
    expect((await firstGroundHit(items, narrow, null))?.seq).toBe(2);
    // In the order they are flown, on the same leg.
    expect(p.samples.every((s, i) => i === 0 || (s.d >= p.samples[i - 1].d && s.to >= p.samples[i - 1].to))).toBe(true);
  });

  it("adds the bump on a slope as well as the highest spot, and nothing on even ground", async () => {
    const S = (d: number) => ({ d, lat: 0, lon: d, to: 1 });
    // Down 200 m over 600 m, with a bump of 50 m at 450 m.
    const slope = async (_: number, d: number) => 500 - d / 3 + (Math.abs(d - 450) < 20 ? 50 : 0) + (Math.abs(d - 30) < 5 ? 15 : 0);
    expect((await withHighGround([S(0), S(600)], slope)).map((s) => s.d)).toEqual([0, 30, 450, 600]);
    expect(await withHighGround([S(0), S(600)], async () => 100)).toHaveLength(2);
    expect(await withHighGround([S(0), S(600)], async () => null)).toHaveLength(2);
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
    // A plane: it glides down to the landing.
    const p = (await computeProfile(items, 30, flat, null, false))!;
    const legs = legClearance(p, null, 30, (s) => items[s].z);
    // Still said to be low, but the land item keeps its altitude.
    expect(legs.map((l) => [l.seq, l.fromSeq, l.fix])).toEqual([[4, 3, null]]);
    // Nor when a package is placed next, which is flown to at the land item's altitude.
    const place = [home, takeoff, wp(10.002, 40), it_(21, 3, 60, 10.004, 0), it_(94, 3, 60, 10.006, 0)];
    const q = (await computeProfile(place, 30, flat, null, false))!;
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

describe("the flight home after a Return row", () => {
  // Round the hill on the way out; the straight way home from row 5 goes over it.
  const at = (lat: number, lon: number, z: number) => ({ ...wp(lon, z), x: lat });
  const hill = async (lat: number, lon: number) => 100 + (Math.abs(lat - 60) < 0.0005 && Math.abs(lon - 10.003) < 0.001 ? 60 : 0);
  const out = [home, takeoff, wp(10.001, 50), at(60.002, 10.001, 50), at(60.002, 10.005, 50), wp(10.005, 50)];
  const rtl = it_(20, 2, 0, 0, 0);
  const plan = [...out, rtl];
  const low = async (items: MissionItem[], min: number, ret = COPTER_RETURN) => legClearance((await computeProfile(items, min, hill, ret))!, null, min, (s) => items[s].z);

  it("is checked against the ground: a copter comes back level at the height it has", async () => {
    expect(await low(out, 20)).toEqual([]);
    const p = (await computeProfile(plan, 20, hill, COPTER_RETURN))!;
    const [leg, ...more] = legClearance(p, null, 20, (s) => plan[s].z);
    expect(more).toEqual([]);
    expect(leg).toMatchObject({ fromSeq: 5, seq: 6, jump: true, ret: true, by: "terrain" });
    expect(leg.clearance).toBeCloseTo(-10);
    expect(lowestClearance(p, null)).toBeCloseTo(-10);
    expect(await firstGroundHit(plan, hill)).toMatchObject({ seq: 6 });
    // Flown level, all the way to over home: 50 m above it.
    const [home_] = p.jumps!;
    expect([home_.planned[0], home_.planned.at(-1)]).toEqual([150, 150]);
    expect(home_.vertices.map((v) => [v.seq, v.lat, v.lon])).toEqual([
      [5, 60, 10.005],
      [6, 60, 10],
    ]);
    // The route itself is as long as before, and its own legs as clear.
    expect(p.total).toBe((await computeProfile(out, 20, hill))!.total);
    expect(p.warnings).toEqual([]);
    // The fix raises the row the vehicle comes home from, never the Return row.
    expect(leg.fix).toEqual({ seq: 5, z: 80 });
    expect(await low(plan.map((x, i) => (i === 5 ? { ...x, z: 80 } : x)), 20)).toEqual([]);
  });

  it("climbs to the return height first when that is higher", async () => {
    // RTL_ALT 100 m: over the hill with 40 m to spare.
    const high = { alt: 100, slope: false };
    expect(await low(plan, 20, high)).toEqual([]);
    const p = (await computeProfile(plan, 50, hill, high))!;
    expect(p.jumps![0].ret).toEqual({ lift: 50 });
    expect(p.jumps![0].planned[0]).toBe(200);
    // 10 m short of 50: the row must come up past the return height by that much.
    const [leg] = legClearance(p, null, 50, (s) => plan[s].z).filter((l) => l.ret);
    expect(leg.clearance).toBeCloseTo(40);
    expect(leg.fix).toEqual({ seq: 5, z: 110 });
    expect((await low(plan.map((x, i) => (i === 5 ? { ...x, z: 110 } : x)), 50, high)).filter((l) => l.ret)).toEqual([]);
    // No return height (ArduCopter's RTL_ALT 0, ArduPlane's -1): at the height it has.
    expect((await low(plan, 20, { alt: null, slope: false })).map((l) => l.clearance)).toEqual([expect.closeTo(-10)]);
  });

  it("a plane in an ArduPilot mission flies straight to its return height over home", async () => {
    const plane = { alt: 100, slope: true };
    const up = (await computeProfile(plan, 20, hill, plane))!.jumps![0];
    expect([up.planned[0], up.planned.at(-1)]).toEqual([150, 200]);
    expect(up.ret).toEqual({ lift: 0 });
    // Down from 120 m to 30 m over home: too close to the hill, which level flight would clear.
    const down = plan.map((x, i) => (i >= 2 && i <= 5 ? { ...x, z: 120 } : x));
    const [leg, ...more] = await low(down, 20, { alt: 30, slope: true });
    expect(more).toEqual([]);
    expect(leg).toMatchObject({ fromSeq: 5, seq: 6, ret: true });
    expect(leg.clearance).toBeGreaterThan(0);
    expect(leg.fix?.seq).toBe(5);
    expect(await low(down.map((x, i) => (i === 5 ? { ...x, z: leg.fix!.z } : x)), 20, { alt: 30, slope: true })).toEqual([]);
    expect(await low(down, 20, { alt: 30, slope: false })).toEqual([]);
  });

  it("is left out when it is not flown or has no height", async () => {
    const jumps = async (items: MissionItem[], ret: typeof COPTER_RETURN | null = COPTER_RETURN) => (await computeProfile(items, 20, hill, ret))!.jumps;
    // A rover or boat.
    expect(await jumps(plan, null)).toBeUndefined();
    // Landed before the Return row.
    expect(await jumps([...out, it_(21, 3, 0, 0, 0), rtl])).toBeUndefined();
    expect(await jumps([...out, it_(21, 3, 60, 10.006, 0), rtl])).toBeUndefined();
    // Still over home.
    expect(await jumps([home, takeoff, rtl, wp(10.005, 50)])).toBeUndefined();
    // Planned with no drone: no home to come back to yet.
    expect(await jumps([{ ...home, x: 0, y: 0 }, ...plan.slice(1)])).toBeUndefined();
  });

  it("takes the way home from the connected vehicle", () => {
    const on = (firmware: string, cls: string) => ({ firmware, class: cls });
    const none = { vehicleSeen: false, params: {}, t: null, profile: null };
    expect(returnFlight(none)).toEqual({ alt: 15, slope: false });
    // With none connected: as the vehicle picked to plan for comes home with its autopilot's defaults.
    const picked = (planFor: string) => {
      useSurveyPrefs.getState().set({ planFor });
      return returnFlight(none);
    };
    try {
      expect(picked("ap-plane")).toEqual({ alt: 100, slope: true });
      expect(picked("ap-quadplane")).toEqual({ alt: 100, slope: true });
      expect(picked("px4-copter")).toEqual({ alt: 60, slope: false });
      expect(picked("px4-vtol")).toEqual({ alt: 60, slope: false });
      expect(picked("ap-rover")).toBeNull();
    } finally {
      useSurveyPrefs.getState().set({ planFor: "ap-copter" });
    }
    expect(returnFlight({ ...none, vehicleSeen: true, t: on("ardupilot", "copter"), params: { RTL_ALT: { value: 3000 } } })).toEqual({ alt: 30, slope: false });
    expect(returnFlight({ ...none, vehicleSeen: true, t: on("ardupilot", "plane"), params: { RTL_ALTITUDE: { value: 120 } } })).toEqual({ alt: 120, slope: true });
    expect(returnFlight({ ...none, vehicleSeen: true, t: on("ardupilot", "plane"), params: { RTL_ALTITUDE: { value: -1 } } })).toEqual({ alt: null, slope: true });
    expect(returnFlight({ ...none, vehicleSeen: true, t: on("px4", "copter"), params: { RTL_RETURN_ALT: { value: 40 } } })).toEqual({ alt: 40, slope: false });
    expect(returnFlight({ ...none, vehicleSeen: true, t: on("ardupilot", "rover") })).toBeNull();
    // RTL_ALT 0: at the height it has, not the default 15 m.
    expect(returnFlight({ ...none, vehicleSeen: true, t: on("ardupilot", "copter"), params: { RTL_ALT: { value: 0 } } })).toEqual({ alt: null, slope: false });
    // A QuadPlane comes home as a plane, at its RTL altitude and not at Q_RTL_ALT.
    const quad = { kind: { vtol: "yes" } };
    expect(returnFlight({ ...none, vehicleSeen: true, t: on("ardupilot", "plane"), profile: quad, params: { RTL_ALTITUDE: { value: 100 }, Q_RTL_ALT: { value: 15 } } })).toEqual({ alt: 100, slope: true });
    // Q_RTL_MODE 3: a QRTL, which flies down to Q_RTL_ALT on the way.
    expect(returnFlight({ ...none, vehicleSeen: true, t: on("ardupilot", "plane"), profile: quad, params: { RTL_ALTITUDE: { value: 100 }, Q_RTL_ALT: { value: 15 }, Q_RTL_MODE: { value: 3 } } })).toEqual({ alt: 15, slope: true });
    expect(returnFlight({ ...none, vehicleSeen: true, t: on("px4", "plane"), profile: quad, params: {} })).toEqual({ alt: 60, slope: false });
  });
});

describe("the flight to a landing", () => {
  // Flat at 100 m, with a hill 60 m high around lon 10.004, where the landing is.
  const hill = async (_lat: number, lon: number) => 100 + (Math.abs(lon - 10.004) < 0.0005 ? 60 : 0);
  const land = (lon: number, frame = 3, command = 21) => it_(command, frame, 60, lon, 0);
  const plan = [home, takeoff, wp(10.002, 50), land(10.004)];
  const low = async (items: MissionItem[], min: number, copter: boolean, elev = hill) => legClearance((await computeProfile(items, min, elev, null, copter))!, null, min, (s) => items[s].z);

  it("a copter flies it at the height it has, into a hill the landing is on", async () => {
    const p = (await computeProfile(plan, 20, hill, null, true))!;
    // Level at 50 m over home all the way; it comes down over the landing.
    expect(p.planned.slice(-3)).toEqual([150, 150, 150]);
    expect(p.vertices.at(-1)).toMatchObject({ seq: 3, land: true, holds: true, amsl: 150 });
    const [leg, ...more] = legClearance(p, null, 20, (s) => plan[s].z);
    expect(more).toEqual([]);
    expect(leg).toMatchObject({ seq: 3, fromSeq: 2, by: "terrain" });
    expect(leg.clearance).toBeCloseTo(-10);
    expect(p.warnings.map((w) => w.seq)).toEqual([3]);
    expect(lowestClearance(p, null)).toBeCloseTo(-10);
    expect(await firstGroundHit(plan, hill)).toMatchObject({ seq: 3 });
    // The Land row's own altitude changes nothing: the waypoint before it comes up.
    expect(leg.fix).toEqual({ seq: 2, z: 80 });
    expect(await low(plan.map((x, i) => (i === 2 ? { ...x, z: 80 } : x)), 20, true)).toEqual([]);
    expect(raiseRow(p, 2, 30).vertices.at(-1)!.amsl).toBe(180);
  });

  it("a plane glides down to it, and that descent has no least height over the ground", async () => {
    // Flat ground: the glide comes down to it, closer than any minimum, and that is no warning.
    const p = (await computeProfile(plan, 20, flat, null, false))!;
    expect(p.vertices.at(-1)).toMatchObject({ seq: 3, land: true, amsl: 100 });
    expect(p.vertices.at(-1)!.holds).toBeUndefined();
    expect(legClearance(p, null, 20, (s) => plan[s].z)).toEqual([]);
    expect(p.warnings).toEqual([]);
    expect(lowestClearance(p, null)).toBeGreaterThanOrEqual(20);
    // Nor is ground a metre or two higher at the touchdown than the heights say.
    const bump = async (_lat: number, lon: number) => 100 + (lon > 10.0039 ? 2 : 0);
    expect(await low(plan, 20, false, bump)).toEqual([]);
  });

  it("a plane's glide that runs into the ground is found", async () => {
    // A ridge 45 m high halfway down the glide from 50 m: 20 m inside it.
    const ridge2 = async (_lat: number, lon: number) => 100 + (Math.abs(lon - 10.003) < 0.0003 ? 45 : 0);
    const p = (await computeProfile(plan, 20, ridge2, null, false))!;
    const [leg, ...more] = legClearance(p, null, 20, (s) => plan[s].z);
    expect(more).toEqual([]);
    expect(leg).toMatchObject({ seq: 3, fromSeq: 2, by: "terrain" });
    expect(leg.clearance).toBeLessThan(-15);
    expect(p.warnings.map((w) => w.seq)).toEqual([3]);
    expect(lowestClearance(p, null)).toBeCloseTo(leg.clearance);
    expect(await firstGroundHit(plan, ridge2, null, false)).toMatchObject({ seq: 3 });
    // The landing stays where it is: the waypoint before it comes up, by enough to be out of the ground.
    expect(leg.fix?.seq).toBe(2);
    const fixed = plan.map((x, i) => (i === 2 ? { ...x, z: leg.fix!.z } : x));
    expect(await low(fixed, 20, false, ridge2)).toEqual([]);
    expect(leg.fix!.z).toBeLessThan(50 + 20 + 45);
    // Out of it, not only less than 3 m inside it.
    const pf = (await computeProfile(fixed, 20, ridge2, null, false))!;
    const glide = pf.samples.flatMap((x, i) => (x.to === pf.vertices.length - 1 ? [pf.planned[i]! - pf.ground[i]!] : []));
    expect(Math.min(...glide)).toBeGreaterThanOrEqual(0);
    expect(Math.min(...glide)).toBeLessThan(2);
    // A landing place on higher ground than the Land row says: the glide ends inside it, and no waypoint can mend that.
    const [end] = await low(plan, 20, false, hill);
    expect(end).toMatchObject({ seq: 3, fromSeq: 2, fix: null });
    expect(end.clearance).toBeCloseTo(-60);
    // A landing in a terrain frame follows the ground down: not checked.
    expect(await low([...plan.slice(0, 3), land(10.004, 10)], 20, false, ridge2)).toEqual([]);
  });

  it("a VTOL landing is flown to level by every vehicle, a copter's landing in a terrain frame is not", async () => {
    const vtol = [...plan.slice(0, 3), land(10.004, 3, 85)];
    expect((await low(vtol, 20, false)).map((l) => [l.fromSeq, l.seq])).toEqual([[2, 3]]);
    expect(routeVertices([...plan.slice(0, 3), land(10.004, 10)], true).at(-1)).toMatchObject({ z: 0, frame: 10, land: true });
    expect(await low([...plan.slice(0, 3), land(10.004, 10)], 20, true)).toEqual([]);
    // A landing where the vehicle is has no leg of its own.
    expect(routeVertices([...plan.slice(0, 3), it_(21, 3, 0, 0, 0)], true).map((v) => v.seq)).toEqual([0, 1, 2]);
  });

  it("over a ridge on the way: found for a copter, at the height of the waypoint before", async () => {
    const ridge2 = async (_lat: number, lon: number) => 100 + (Math.abs(lon - 10.003) < 0.0003 ? 45 : 0);
    const far = [home, takeoff, wp(10.002, 50), land(10.006)];
    const [leg] = await low(far, 20, true, ridge2);
    expect(leg).toMatchObject({ seq: 3, fromSeq: 2 });
    expect(leg.clearance).toBeCloseTo(5);
    expect(leg.fix).toEqual({ seq: 2, z: 65 });
  });

  it("takes the vehicle connected, else the one Plan is set to plan for", () => {
    const before = useApp.getState();
    try {
      expect(landsLevel()).toBe(true);
      useSurveyPrefs.getState().set({ planFor: "ap-plane" });
      expect(landsLevel()).toBe(false);
      useSurveyPrefs.getState().set({ planFor: "px4-copter" });
      expect(landsLevel()).toBe(true);
      const kind = (cls: string) => ({ kind: { firmware: "ardupilot", class: cls, vtol: "no" } }) as never;
      useApp.setState({ vehicleSeen: true, profile: kind("plane") });
      expect(landsLevel()).toBe(false);
      useApp.setState({ profile: kind("copter") });
      expect(landsLevel()).toBe(true);
      // An ArduPilot QuadPlane takes a Land row as a VTOL landing, unless Q_OPTIONS lets it land as a plane (bit 2).
      const quad = (firmware: string) => ({ kind: { firmware, class: "plane", vtol: "yes" } }) as never;
      useApp.setState({ profile: quad("ardupilot"), params: {} });
      expect(landsLevel()).toBe(true);
      useApp.setState({ params: { Q_OPTIONS: { value: 1 } } as never });
      expect(landsLevel()).toBe(true);
      useApp.setState({ params: { Q_OPTIONS: { value: 5 } } as never });
      expect(landsLevel()).toBe(false);
      useApp.setState({ profile: quad("px4"), params: {} });
      expect(landsLevel()).toBe(false);
      useApp.setState({ vehicleSeen: false });
      useSurveyPrefs.getState().set({ planFor: "ap-quadplane" });
      expect(landsLevel()).toBe(true);
      useSurveyPrefs.getState().set({ planFor: "px4-vtol" });
      expect(landsLevel()).toBe(false);
    } finally {
      useApp.setState({ vehicleSeen: before.vehicleSeen, profile: before.profile, params: before.params });
      useSurveyPrefs.getState().set({ planFor: "ap-copter" });
    }
  });
});
