import { describe, expect, it } from "vitest";
import type { FleetVehicle, MissionItem, VehicleCommands } from "./core";
import { DELIVERY_SETTINGS, defaultDelivery, deliveryBlocks, deliveryItems, type Delivery, type DropMethod } from "./delivery";
import { distanceM } from "./geo";
import { LANDING_SETTINGS, defaultPattern, landingItems } from "./landing";
import { CMD } from "./mission";
import { SYNC_DEFAULTS, at, buildMissions, checkVehicle, drawnTrack, fenceBreach, heightAboveHome, isRoutePoint, localFrame, looksLikeLanes, offsetRoute, planSync, raise, returnModel, returnParams, separation, slotOrder, splitRoute, track, trackStats, withSpeed } from "./missionSync";
import type { FenceZone } from "./geofence";
import { PLAN_VEHICLES } from "./survey";
import table from "./vehicleCommands.fixture.json";

const LAT = 59.9;
const LON = 10.7;
const f = localFrame(LAT, LON);

function item(seq: number, command: number, x = 0, y = 0, z = 0, p: Partial<MissionItem> = {}): MissionItem {
  return { seq, frame: 3, command, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z, ...p };
}
/** A waypoint `e` m east and `n` m north of the origin. */
function wp(seq: number, e: number, n: number, z = 30): MissionItem {
  const [lat, lon] = f.from(e, n);
  return item(seq, CMD.NAV_WAYPOINT, lat, lon, z);
}
const home = item(0, CMD.NAV_WAYPOINT, LAT, LON, 0, { frame: 0 });
const takeoff = item(1, CMD.NAV_TAKEOFF, 0, 0, 20);
const rtl = item(99, CMD.NAV_RETURN_TO_LAUNCH);

/** East/north metres of a row. */
const en = (it: MissionItem) => f.to(it.x, it.y).map((v) => Math.round(v * 10) / 10);

describe("offsetRoute", () => {
  it("moves a straight northbound route sideways, right is east", () => {
    const m = [home, takeoff, wp(2, 0, 100), wp(3, 0, 300), rtl];
    const r = offsetRoute(m, 20);
    expect(en(r[2])).toEqual([20, 100]);
    expect(en(r[3])).toEqual([20, 300]);
    expect(en(offsetRoute(m, -15)[3])).toEqual([-15, 300]);
    // Home, takeoff and return have no place of their own and stay.
    expect(r[0]).toEqual(home);
    expect(r[1]).toEqual(takeoff);
    expect(r[4]).toEqual(rtl);
  });

  it("keeps both legs the same distance away at a corner", () => {
    // North 200 m, then east 200 m: the right side is inside the turn.
    const m = [home, wp(1, 0, 0), wp(2, 0, 200), wp(3, 200, 200)];
    const r = offsetRoute(m, 10);
    expect(en(r[2])).toEqual([10, 190]);
    expect(en(r[1])).toEqual([10, 0]);
    expect(en(r[3])).toEqual([200, 190]);
  });

  it("caps a hairpin and handles a single point", () => {
    const m = [home, wp(1, 0, 0), wp(2, 0, 100), wp(3, 1, 0)];
    const r = offsetRoute(m, 10);
    const [x, y] = f.to(r[2].x, r[2].y);
    expect(Math.hypot(x, y - 100)).toBeLessThanOrEqual(30.01);
    expect(en(offsetRoute([home, wp(1, 0, 0)], 10)[1])).toEqual([10, 0]);
  });
});

describe("raise", () => {
  it("adds height to rows with a height except landings", () => {
    const land = item(4, CMD.NAV_LAND, 0, 0, 0);
    const r = raise([home, takeoff, wp(2, 0, 100, 30), land], 5);
    expect(r.map((x) => x.z)).toEqual([0, 25, 35, 0]);
    expect(raise([home, item(1, 85, LAT, LON, 0)], 5)[1].z).toBe(0);
  });
  it("leaves camera targets and a home to set where they are", () => {
    const r = raise([home, item(1, 195, LAT, LON, 2), item(2, 179, LAT, LON, 584, { frame: 0 }), item(3, 113, 0, 0, 40, { frame: 2 }), wp(4, 0, 100, 30), item(5, 201, LAT, LON, 2), item(6, 80, LAT, LON, 2)], 5);
    expect(r.map((x) => x.z)).toEqual([0, 2, 584, 45, 35, 2, 2]);
  });
});

describe("splitRoute", () => {
  // A 6-lane survey: lanes run north, 30 m apart, as pairs of waypoints.
  const lanes: MissionItem[] = [home, takeoff, item(2, 206, 0, 0, 0, { frame: 2, param1: 25 })];
  for (let k = 0; k < 6; k++) {
    const e = k * 30;
    const [a, b] = k % 2 === 0 ? [0, 300] : [300, 0];
    lanes.push(wp(lanes.length, e, a), wp(lanes.length + 1, e, b));
  }
  lanes.push(item(lanes.length, 206, 0, 0, 0, { frame: 2, param1: 0 }), item(lanes.length + 1, CMD.NAV_RETURN_TO_LAUNCH));

  it("gives each vehicle whole lanes, with takeoff, camera and return", () => {
    const parts = splitRoute(lanes, 3);
    expect(parts).toHaveLength(3);
    for (const p of parts) {
      const wps = p.filter((x) => x.command === CMD.NAV_WAYPOINT && x.seq > 0);
      expect(wps).toHaveLength(4); // two lanes each
      expect(p[1].command).toBe(CMD.NAV_TAKEOFF);
      expect(p.find((x) => x.command === 206)?.param1).toBe(25); // camera on
      expect(p[p.length - 1].command).toBe(CMD.NAV_RETURN_TO_LAUNCH);
      expect(p.map((x) => x.seq)).toEqual(p.map((_, i) => i));
    }
    // Every lane is flown exactly once.
    const all = parts.flatMap((p) => p.filter((x) => x.command === CMD.NAV_WAYPOINT && x.seq > 0).map((x) => en(x).join()));
    expect(new Set(all).size).toBe(12);
  });

  it("gives everyone the whole plan when there are too few waypoints", () => {
    const m = [home, takeoff, wp(2, 0, 100)];
    expect(splitRoute(m, 3)).toEqual([m, m, m]);
  });
});

describe("slotOrder and buildMissions", () => {
  const m = [home, takeoff, wp(2, 0, 100), wp(3, 0, 300), rtl];
  const at = (sysid: number, e: number) => {
    const [lat, lon] = f.from(e, -20);
    return { sysid, lat, lon };
  };

  it("orders vehicles from left to right across the first leg", () => {
    expect(slotOrder(m, [at(1, 30), at(2, -30), at(3, 0)])).toEqual([2, 3, 1]);
  });

  it("centres the copies on the route and steps the height", () => {
    const out = buildMissions(m, [at(1, 30), at(2, -30), at(3, 0)], { ...SYNC_DEFAULTS, side: 20, altStep: 5 });
    expect(out.map((x) => x.sysid)).toEqual([2, 3, 1]);
    expect(out.map((x) => en(x.items[2])[0])).toEqual([-20, 0, 20]);
    expect(out.map((x) => x.items[1].z)).toEqual([20, 25, 30]);
    expect(out.map((x) => x.items[2].z)).toEqual([30, 35, 40]);
  });

  it("puts every copy on one side and uses each vehicle's home as row 0", () => {
    const out = buildMissions(m, [at(1, 0), at(2, 10)], { ...SYNC_DEFAULTS, spread: "left", altStep: 0 }, { 2: { lat: 60, lon: 11 } });
    expect(out.map((x) => en(x.items[2])[0])).toEqual([-20, 0]);
    expect(out[1].items[0]).toMatchObject({ x: 60, y: 11 });
  });
});

describe("track and separation", () => {
  const m = [home, takeoff, wp(2, 0, 100, 20), wp(3, 0, 300, 20), rtl];

  it("flies to a package drop at the height it has, goes down and climbs back", () => {
    const tr = track([home, takeoff, wp(2, 0, 100, 20), { ...wp(3, 0, 300, 0), command: 94 }, rtl], { lat: LAT, lon: LON }, 10, 0);
    expect(tr.map((p) => p.alt)).toEqual([0, 20, 20, 20, 0, 20, 20, 0]);
    // 8 s down and 8 s up over the drop.
    expect(tr[5].t - tr[3].t).toBeCloseTo(16);
  });

  it("takes a climb or descent speed for what it is, not for the cruise speed", () => {
    const set = (type: number, v: number) => item(1, CMD.DO_CHANGE_SPEED, 0, 0, 0, { param1: type, param2: v });
    const times = (row: MissionItem) => track([home, row, takeoff, wp(3, 0, 100, 20), wp(4, 0, 300, 20), rtl], { lat: LAT, lon: LON }, 10, 0).map((p) => Math.round(p.t));
    // 20 m up at 1 m/s = 20 s, the rest as before.
    expect(times(set(2, 1))).toEqual([0, 20, 30, 50, 80, 88]);
    // 10 m down on the last leg at 0.2 m/s = 50 s; the landing keeps its own speed.
    const lower = (last: MissionItem) => track([home, set(3, 0.2), takeoff, wp(3, 0, 100, 20), wp(4, 0, 300, 10), last], { lat: LAT, lon: LON }, 10, 0).map((p) => Math.round(p.t));
    expect(lower(rtl)).toEqual([0, 8, 18, 68, 98, 102]);
    expect(lower(item(5, CMD.NAV_LAND))).toEqual([0, 8, 18, 68, 72]);
    expect(times(set(1, 5))).toEqual([0, 8, 28, 68, 128, 136]);
  });

  it("climbs, flies the legs at speed and comes home", () => {
    const tr = track(m, { lat: LAT, lon: LON }, 10, 0);
    // Climb 20 m at 2.5 m/s = 8 s, 100 m, 200 m, 300 m back, 8 s down.
    expect(tr.map((p) => Math.round(p.t))).toEqual([0, 8, 18, 38, 68, 76]);
    expect(trackStats(tr).dist).toBeCloseTo(600, 0);
    expect(at(tr, 13).alt).toBe(20);
    expect(distanceM(at(tr, 13).lat, at(tr, 13).lon, LAT, LON)).toBeCloseTo(50, 0);
    expect(at(tr, 500).alt).toBe(0);
  });

  it("finds two vehicles on the same route too close, and offsets far enough", () => {
    const start = { lat: LAT, lon: LON };
    const same = separation([
      { sysid: 1, track: track(m, start, 10, 0) },
      { sysid: 2, track: track(m, start, 10, 1) },
    ]);
    expect(same[0].dist).toBeLessThan(10);
    const [lat, lon] = f.from(25, 0);
    const out = buildMissions(m, [{ sysid: 1, ...start }, { sysid: 2, lat, lon }], { ...SYNC_DEFAULTS, side: 25, altStep: 0 });
    const apart = separation(out.map((x) => ({ sysid: x.sysid, track: track(x.items, x.sysid === 1 ? start : { lat, lon }, 10, 0) })));
    expect(apart[0].dist).toBeGreaterThan(20);
  });

  it("sees that a time gap alone doesn't help on an out-and-back route", () => {
    const start = (e: number) => {
      const [lat, lon] = f.from(e, 0);
      return { sysid: 0, lat, lon };
    };
    // 10 s apart on the same route: the first one comes home head-on
    // into the second one's way out.
    const gapOnly = separation([0, 1].map((i) => ({ sysid: i + 1, track: track(m, start(i * 15), 10, i * 10) })));
    expect(gapOnly[0].dist).toBeLessThan(5);
    // Side by side, 15 m apart, each on its own copy of the route.
    const starts = [0, 1, 2].map((i) => ({ ...start(i * 15), sysid: i + 1 }));
    const out = buildMissions(m, starts, { ...SYNC_DEFAULTS, side: 15, spread: "right", altStep: 0 });
    const r = separation(out.map((x, i) => ({ sysid: x.sysid, track: track(x.items, starts.find((s) => s.sysid === x.sysid)!, 10, i * 10) })));
    expect(r).toHaveLength(3);
    expect(r[0].dist).toBeGreaterThan(10);
  });
});

function veh(p: Partial<FleetVehicle> = {}): FleetVehicle {
  const row = table.find((r) => r.firmware === (p.firmware ?? "ardupilot") && r.class === (p.class ?? "copter") && r.vtol === (p.vtol ?? "no"))!;
  return { sysid: 1, firmware: "ardupilot", class: "copter", vtol: "no", commands: row.commands as VehicleCommands, health: "ok", mode: "LOITER", armed: false, gps_fix: 3, battery_remaining: 90, ...p } as FleetVehicle;
}

describe("a plan that repeats", () => {
  // A square flown again from its first corner.
  const loop = (times: number) => [home, takeoff, wp(2, 0, 100), wp(3, 0, 300), wp(4, 200, 300), wp(5, 200, 100), item(6, CMD.DO_JUMP, 0, 0, 0, { frame: 2, param1: 2, param2: times }), rtl];
  const start = { lat: LAT, lon: LON };
  const row = table.find((r) => r.firmware === "ardupilot" && r.class === "copter" && r.vtol === "no")!;
  const copter = (sysid: number, e: number) => {
    const [lat, lon] = f.from(e, 0);
    return { firmware: "ardupilot", class: "copter", vtol: "no", sysid, commands: row.commands as VehicleCommands, health: "ok", mode: "LOITER", armed: false, gps_fix: 3, battery_remaining: 90, lat, lon, has_position: true, home_lat: lat, home_lon: lon, home_alt: 5, has_home: true } as FleetVehicle;
  };
  const o = { ...SYNC_DEFAULTS, side: 30, altStep: 0, gap: 0, speed: 10 };

  it("times every pass", () => {
    const fly = (n: number) => planSync(loop(n), [copter(1, 0)], o).rows[0];
    const lap = 800;
    expect(fly(2).dist - fly(0).dist).toBeCloseTo(2 * lap, -1);
    expect(fly(2).time - fly(0).time).toBeCloseTo((2 * lap) / 10, 0);
    // The Return after the last pass is still flown.
    expect(fly(2).track.at(-1)).toMatchObject({ alt: 0, lat: LAT, lon: LON });
  });

  it("sees one vehicle meet another on its next pass", () => {
    // The second starts so late that the first is around again when it joins the loop.
    const gap = 80;
    const once = planSync(loop(0), [copter(1, 0), copter(2, 30)], { ...o, side: 5, gap });
    expect(once.tooClose).toBe(false);
    expect(planSync(loop(1), [copter(1, 0), copter(2, 30)], { ...o, side: 5, gap }).tooClose).toBe(true);
    expect(planSync(loop(-1), [copter(1, 0), copter(2, 30)], { ...o, side: 5, gap }).tooClose).toBe(true);
  });

  it("flies a jump without end for as long as the last vehicle needs, and doesn't leave it hovering", () => {
    // Five rounds before the second one starts: it still meets the first.
    const late = planSync(loop(-1), [copter(1, 0), copter(2, 30)], { ...o, side: 0, gap: 400 });
    expect(late.tooClose).toBe(true);
    const [a, b] = late.rows.map((r) => r.track);
    expect(a.at(-1)!.t).toBeGreaterThan(b[0].t + 2 * 80);
    // Where the track of an endless one stops, it isn't: nothing is compared after that.
    const [lat, lon] = f.from(0, 100);
    const stops = [{ t: 0, lat: LAT, lon: LON, alt: 30 }, { t: 10, lat, lon, alt: 30 }];
    const [far] = f.from(0, 900);
    const comes = [{ t: 0, lat: far, lon, alt: 30 }, { t: 80, lat, lon, alt: 30 }];
    expect(separation([{ sysid: 1, track: stops }, { sysid: 2, track: comes }])[0].dist).toBeCloseTo(0, 1);
    expect(separation([{ sysid: 1, track: stops, endless: true }, { sysid: 2, track: comes }])[0].dist).toBeCloseTo(700, -1);
  });

  it("checks many repeats to the end", () => {
    const p = planSync(loop(2000), [1, 2, 3, 4, 5].map((k) => copter(k, k * 30)), { ...o, gap: 5 });
    expect(p.rows[0].endless).toBe(false);
    expect(p.rows[0].track.at(-1)!.alt).toBe(0);
  });

  it("gives one pass of a jump without end, and never the rows after it", () => {
    const r = planSync(loop(-1), [copter(1, 0)], o).rows[0];
    expect(r.endless).toBe(true);
    expect(r.dist).toBeCloseTo(700, -1);
    expect(r.returnAt).toBeNull();
    expect(r.track.at(-1)!.alt).toBe(30);
  });

  it("draws a leg once, however often it is flown", () => {
    const tr = track(loop(3), start, 10, 0);
    const legs = (x: { lat: number }[][]) => x.reduce((n, l) => n + l.length - 1, 0);
    expect(tr.length).toBeGreaterThan(16);
    // Takeoff, 4 corners, the way back into the loop, home and down.
    expect(legs(drawnTrack(tr))).toBe(8);
    expect(drawnTrack(track(loop(0), start, 10, 0))).toHaveLength(1);
  });
});

describe("the way home", () => {
  const ap = (cls: string, vtol = "no", firmware = "ardupilot") => ({ firmware, class: cls, vtol }) as FleetVehicle;
  const top = (tr: { alt: number }[]) => Math.max(...tr.map((p) => p.alt));
  const m = [home, takeoff, wp(2, 0, 500, 60), rtl];
  const start = { lat: LAT, lon: LON };

  it("goes home at each vehicle's own return height, not at the height it has", () => {
    const fly = (v: FleetVehicle, params = {}) => track(m, start, 15, 0, undefined, returnModel(v, params));
    // ArduPlane's RTL_ALTITUDE, 100 m unless set, reached on the way home; it circles there and never lands.
    expect(fly(ap("plane")).at(-1)).toMatchObject({ alt: 100, lat: LAT });
    expect(fly(ap("plane"), { RTL_ALTITUDE: { value: 40 } }).at(-1)!.alt).toBe(40);
    expect(fly(ap("plane"), { RTL_ALTITUDE: { value: -1 } }).at(-1)!.alt).toBe(60);
    // A copter goes up to RTL_ALT first (in cm), and lands.
    const copter = fly(ap("copter"), { RTL_ALT: { value: 8000 } });
    expect(top(copter)).toBe(80);
    expect(copter.at(-1)!.alt).toBe(0);
    expect(top(fly(ap("copter")))).toBe(60);
    // A QuadPlane circles unless Q_RTL_MODE lands it.
    expect(fly(ap("plane", "yes")).at(-1)!.alt).toBe(100);
    expect(fly(ap("plane", "yes"), { Q_RTL_MODE: { value: 1 } }).at(-1)!.alt).toBe(0);
    // A PX4 plane comes home at RTL_RETURN_ALT and circles at RTL_DESCEND_ALT.
    const px4 = fly(ap("plane", "no", "px4"), { RTL_RETURN_ALT: { value: 90 }, RTL_DESCEND_ALT: { value: 35 } });
    expect([top(px4), px4.at(-1)!.alt]).toEqual([90, 35]);
    // A PX4 VTOL hovers again over home and lands, unless RTL_LAND_DELAY is -1.
    expect(fly(ap("plane", "yes", "px4")).at(-1)!.alt).toBe(0);
    expect(fly(ap("plane", "yes", "px4"), { RTL_LAND_DELAY: { value: -1 } }).at(-1)!.alt).toBe(30);
  });

  it("asks every vehicle for the parameters it reads", () => {
    expect(returnParams(ap("copter"))).toContain("RTL_ALT");
    expect(returnParams(ap("plane"))).toEqual(["RTL_ALTITUDE", "RTL_RADIUS", "WP_LOITER_RAD"]);
    expect(returnParams(ap("plane", "yes"))).toContain("Q_RTL_MODE");
    expect(returnParams(ap("rover"))).toEqual([]);
  });

  it("finds two planes too close when both end circling over home at the same height", () => {
    // As flown by two ArduPlane simulators: 60 and 70 m on the route, both at 100 m after Return.
    const row = table.find((r) => r.firmware === "ardupilot" && r.class === "plane" && r.vtol === "no")!;
    const plane = (sysid: number, e: number) => {
      const [lat, lon] = f.from(e, 0);
      return { ...ap("plane"), sysid, commands: row.commands as VehicleCommands, health: "ok", mode: "MANUAL", armed: false, gps_fix: 3, battery_remaining: 90, lat, lon, has_position: true, home_lat: lat, home_lon: lon, home_alt: 5, has_home: true } as FleetVehicle;
    };
    const plan = [home, takeoff, wp(2, 0, 700, 60), wp(3, 600, 700, 60), rtl];
    const o = { ...SYNC_DEFAULTS, side: 40, altStep: 10, gap: 10, speed: 16 };
    const check = (alts: number[]) => planSync(plan, [plane(1, 0), plane(2, 25)], o, [], undefined, (v) => returnModel(v, { RTL_ALTITUDE: { value: alts[v.sysid - 1] } }));
    const same = check([100, 100]);
    expect(same).toMatchObject({ tooClose: true, onReturn: true });
    expect(same.closest[0].dist).toBe(0);
    expect(check([100, 120])).toMatchObject({ tooClose: false, onReturn: false });
    // Circles that don't reach each other are as far apart as their edges.
    const far = planSync(plan, [plane(1, 0), plane(2, 300)], { ...o, side: 300 });
    expect(far.closest[0].dist).toBeCloseTo(180, 0);
    // Only one of them circles: a copter that lands inside or on the circle, not over its centre.
    const legs = [{ t: 0, lat: LAT + 0.01, lon: LON, alt: 100 }, { t: 10, lat: LAT, lon: LON, alt: 100 }];
    const beside = (e: number, alt: number) => {
      const [lat, lon] = f.from(e, 0);
      return [{ t: 0, lat, lon, alt: 0 }, { t: 60, lat, lon, alt }];
    };
    const gap = (e: number, alt: number) => separation([{ sysid: 1, track: legs, circle: 60 }, { sysid: 2, track: beside(e, alt) }])[0].dist;
    expect(gap(60, 100)).toBeCloseTo(0, 0);
    expect(gap(20, 100)).toBeCloseTo(40, 0);
    expect(gap(100, 100)).toBeCloseTo(40, 0);
    // One that flies across the circle meets it on the way.
    const across = [{ t: 0, lat: LAT, lon: LON - 0.1, alt: 100 }, { t: 20, lat: LAT, lon: LON - 0.1, alt: 100 }, { t: 90, lat: LAT, lon: LON + 0.1, alt: 100 }];
    const met = separation([{ sysid: 1, track: legs, circle: 60 }, { sysid: 2, track: across }])[0];
    expect(met.dist).toBeCloseTo(0, 1);
    // One on its way home meets the other still on its way out: a start gap or a height step helps there.
    const out = [home, takeoff, wp(2, 0, 700, 60), rtl];
    const meet = planSync(out, [plane(1, 0), plane(2, 25)], { ...o, side: 0, altStep: 0, gap: 8 }, [], undefined, (v) => returnModel(v, { RTL_ALTITUDE: { value: v.sysid === 1 ? 62 : 120 } }));
    expect(meet).toMatchObject({ tooClose: true, onReturn: false });
    expect(meet.closest[0].t).toBeGreaterThan(meet.rows[0].returnAt!);
    // On the route itself the height step or a gap is still the way out.
    expect(planSync(plan.slice(0, -1), [plane(1, 0), plane(2, 25)], { ...o, side: 0, altStep: 0, gap: 0 })).toMatchObject({ tooClose: true, onReturn: false });
  });
});

describe("checkVehicle", () => {
  const m = [home, takeoff, wp(2, 0, 100), rtl];
  const keys = (c: ReturnType<typeof checkVehicle>) => [...c.blocks, ...c.warnings].map((x) => x.key.replace("fleetMission.check.", ""));

  it("is quiet for a healthy copter", () => {
    expect(keys(checkVehicle(veh(), m, []))).toEqual([]);
  });
  it("blocks a lost link and an unknown vehicle", () => {
    expect(checkVehicle(veh({ health: "lost" }), m, []).blocks.map((x) => x.key)).toContain("fleetMission.check.linkLost");
    expect(checkVehicle(veh({ firmware: "generic" }), m, []).blocks.length).toBeGreaterThan(0);
  });
  it("warns about battery, GPS, a mission in flight, takeoff on a rover and VTOL items", () => {
    expect(keys(checkVehicle(veh({ battery_remaining: 20, gps_fix: 1 }), m, []))).toEqual(["noGps", "lowBattery"]);
    expect(keys(checkVehicle(veh({ armed: true, mode: "AUTO" }), m, []))).toEqual(["inMission"]);
    expect(keys(checkVehicle(veh({ class: "rover" }), m, []))).toContain("groundTakeoff");
    expect(keys(checkVehicle(veh(), [...m, item(4, 85)], []))).toContain("needsVtol");
  });
  it("finds the first row outside the fence", () => {
    const [lat, lon] = f.from(0, 50);
    const zone = { kind: "circle" as const, inclusion: true, points: [{ lat, lon }], radius: 60 };
    expect(fenceBreach(m, [zone])).toBe(null);
    expect(fenceBreach([...m.slice(0, 3), wp(3, 0, 500)], [zone])).toBe(3);
    expect(keys(checkVehicle(veh(), [...m.slice(0, 3), wp(3, 0, 500)], [zone]))).toEqual(["outsideFence"]);
  });
  it("finds the way between two rows, and the way home, through a keep-out zone", () => {
    const pole = (e: number, n: number) => {
      const [lat, lon] = f.from(e, n);
      return { kind: "circle" as const, inclusion: false, points: [{ lat, lon }], radius: 15 };
    };
    const items = [home, takeoff, wp(2, 0, 200), wp(3, 200, 200), rtl];
    const v = veh({ sysid: 1, has_home: true, home_lat: LAT, home_lon: LON, home_alt: 0, lat: LAT, lon: LON, has_position: true });
    const warns = (z: FenceZone[]) => planSync(items, [v], { ...SYNC_DEFAULTS, side: 0 }, z).rows[0].check.warnings.map((w) => w.key.split(".").pop());
    expect(warns([pole(100, 200)])).toEqual(["crossesFence"]);
    expect(warns([pole(100, 100)])).toEqual(["crossesFence"]);
    expect(warns([pole(50, 120)])).toEqual([]);
    // A row in it says so already.
    expect(warns([pole(0, 200)])).toEqual(["outsideFence"]);
  });
  it("wants every row in all keep-in zones, unless the vehicle allows their union", () => {
    const at = (n: number) => {
      const [lat, lon] = f.from(0, n);
      return { kind: "circle" as const, inclusion: true, points: [{ lat, lon }], radius: 60 };
    };
    const items = [...m.slice(0, 2), wp(2, 0, 50), wp(3, 0, 100)];
    expect(fenceBreach(items, [at(50), at(100)])).toBe(null);
    expect(fenceBreach(items, [at(50), at(150)])).toBe(2);
    expect(fenceBreach(items, [at(50), at(150)], true)).toBe(null);
  });
});

describe("planSync", () => {
  it("builds, times and checks every vehicle, and flags routes that come too close", () => {
    const m = [home, takeoff, wp(2, 0, 100, 20), wp(3, 0, 300, 20), rtl];
    const pos = (sysid: number, e: number, p: Partial<FleetVehicle> = {}) => {
      const [lat, lon] = f.from(e, -20);
      return veh({ sysid, lat, lon, has_position: true, has_home: true, home_lat: lat, home_lon: lon, ...p });
    };
    const vs = [pos(1, 0), pos(2, 20), pos(3, 40), veh({ sysid: 4, has_position: false, has_home: false })];
    const p = planSync(m, vs, { ...SYNC_DEFAULTS, side: 20, gap: 5, speed: 10 });
    expect(p.rows.map((r) => [r.sysid, r.slot, r.delay])).toEqual([
      [1, 0, 0],
      [2, 1, 5],
      [3, 2, 10],
    ]);
    expect(p.left.map((l) => l.sysid)).toEqual([4]);
    expect(p.rows[0].time).toBeGreaterThan(60);
    expect(p.tooClose).toBe(false);
    const tight = planSync(m, vs.slice(0, 3), { ...SYNC_DEFAULTS, side: 3, gap: 0, altStep: 0, minSep: 10 });
    expect(tight.tooClose).toBe(true);
  });
});

describe("splitRoute on a plain route", () => {
  it("shares the legs, each share ending where the next one starts", () => {
    const m = [home, takeoff, wp(2, 0, 0), wp(3, 0, 100), wp(4, 0, 200), wp(5, 0, 300), rtl];
    const parts = splitRoute(m, 3).map((p) => p.filter((x) => x.command === CMD.NAV_WAYPOINT && x.seq > 0).map((x) => en(x)[1]));
    expect(parts).toEqual([
      [0, 100],
      [100, 200],
      [200, 300],
    ]);
  });
});

describe("splitRoute with a landing or a delivery", () => {
  const nav = (p: MissionItem[]) => p.slice(1).filter(isRoutePoint).map((x) => [x.command, ...en(x)]);
  const s = DELIVERY_SETTINGS;
  const copter = PLAN_VEHICLES.find((p) => p.id === "ap-copter")!.v;
  const plane = PLAN_VEHICLES.find((p) => p.id === "ap-plane")!.v;
  const place = (e: number, n: number) => ({ lat: f.from(e, n)[0], lon: f.from(e, n)[1] });
  const drop = (method: DropMethod, e: number, n: number, p: Partial<Delivery> = {}) => deliveryItems({ ...defaultDelivery(place(e, n), method, 40), ...p }, s, copter);

  it("gives every plane the whole approach, and shares only the route", () => {
    for (const loiter of [true, false]) {
      const route = [home, takeoff, wp(2, 0, 900), wp(3, 400, 900), wp(4, 400, 950), wp(5, 0, 950)];
      const landing = landingItems({ ...defaultPattern("fixedwing", place(0, 0), 0), loiter }, LANDING_SETTINGS, plane, route);
      const parts = splitRoute([...route, ...landing], 2);
      expect(nav(parts[0]).slice(0, 2)).toEqual([[16, 0, 900], [16, 400, 900]]);
      for (const p of parts) expect(p.slice(-landing.length)).toEqual(landing.map((it, k) => ({ ...it, seq: p.length - landing.length + k })));
      // Two lanes, one each.
      expect(parts.map((p) => p.length)).toEqual([4 + landing.length, 4 + landing.length]);
    }
  });

  it("never cuts a delivery in two", () => {
    // Three vehicles and three legs; the middle place is a delivery of five rows.
    const m = [home, takeoff, wp(2, 0, 100), ...drop("gripper", 0, 200), wp(8, 0, 300), wp(9, 0, 400), rtl];
    const parts = splitRoute(m, 3);
    expect(parts.map((p) => p.filter((x) => x.command === 211).length).sort()).toEqual([0, 0, 1]);
    const with5 = parts.find((p) => p.some((x) => x.command === 211))!;
    expect(deliveryBlocks(with5)).toHaveLength(1);
    // Nobody else comes down to the drop height.
    for (const p of parts) if (p !== with5) expect(Math.min(...p.slice(2).filter(isRoutePoint).map((x) => x.z))).toBeGreaterThanOrEqual(20);
  });

  it("lets one vehicle deliver when there are too few places to share", () => {
    for (const method of ["gripper", "place"] as const) {
      const m = [home, takeoff, wp(2, 0, 100), ...drop(method, 0, 200), rtl].map((it, seq) => ({ ...it, seq }));
      const [a, b] = splitRoute(m, 2);
      expect(a).toEqual(m);
      expect(b.map((x) => x.command)).toEqual([16, 22, 16, 20]);
      expect(b.map((x) => x.seq)).toEqual([0, 1, 2, 3]);
    }
  });

  it("doesn't let the next vehicle's load go at its start", () => {
    for (const method of ["gripper", "servo", "winch", "place"] as const) {
      const m = [home, takeoff, wp(2, 0, 0), ...drop(method, 0, 100), wp(9, 0, 200), wp(10, 0, 300), ...drop(method, 0, 400), rtl].map((it, seq) => ({ ...it, seq }));
      const parts = splitRoute(m, 2);
      for (const p of parts) {
        expect(deliveryBlocks(p)).toHaveLength(1);
        const rows = p.filter((x) => [94, 183, 211, 42600].includes(x.command)).length;
        expect(rows).toBe(drop(method, 0, 0).filter((x) => [94, 183, 211, 42600].includes(x.command)).length);
      }
    }
    const chute = item(3, 208, 0, 0, 0, { param1: 2, frame: 2 });
    const parts = splitRoute([home, takeoff, wp(2, 0, 0), chute, wp(4, 0, 100), wp(5, 0, 200), wp(6, 0, 300), rtl], 2);
    expect(parts.map((p) => p.some((x) => x.command === 208))).toEqual([true, false]);
  });
});

describe("Copilot review fixes", () => {
  it("keeps the direction at a point that sits on the one before it", () => {
    // A waypoint and a landing on the same spot at the end of a northbound route.
    const [lat, lon] = f.from(0, 100);
    const m = [home, wp(1, 0, 0), wp(2, 0, 100), item(3, CMD.NAV_LAND, lat, lon, 0)];
    const r = offsetRoute(m, 10);
    expect(en(r[3])).toEqual([10, 100]);
    expect(en(r[2])).toEqual([10, 100]);
  });

  it("leaves positioned DO commands out of the route and the timing", () => {
    const [lat, lon] = f.from(500, 500);
    const roi = item(3, 201, lat, lon, 0);
    expect(isRoutePoint(roi)).toBe(false);
    const m = [home, takeoff, wp(2, 0, 100, 20), roi, wp(4, 0, 200, 20)];
    expect(offsetRoute(m, 10)[3]).toEqual(roi);
    const tr = track(m, { lat: LAT, lon: LON }, 10, 0);
    expect(tr).toHaveLength(4);
  });

  it("shares an even number of plain waypoints by legs, not as lanes", () => {
    const m = [home, takeoff, wp(2, 0, 0), wp(3, 0, 100), wp(4, 50, 150), wp(5, 100, 150), rtl];
    expect(looksLikeLanes(m, [2, 3, 4, 5])).toBe(false);
    const parts = splitRoute(m, 2).map((p) => p.filter((x) => x.command === CMD.NAV_WAYPOINT && x.seq > 0).length);
    expect(parts).toEqual([2, 3]);
  });

  it("points jumps at their new rows and drops jumps into another share", () => {
    // Four lanes. After lane 1 a jump back to lane 1's start; after lane 3 a
    // jump back to lane 0, which the second share doesn't fly.
    const m: MissionItem[] = [home, takeoff];
    const lane = (k: number) => {
      const [a, b] = k % 2 === 0 ? [0, 300] : [300, 0];
      m.push(wp(m.length, k * 30, a), wp(m.length + 1, k * 30, b));
    };
    lane(0);
    lane(1);
    m.push(item(m.length, CMD.DO_JUMP, 0, 0, 0, { frame: 2, param1: 4, param2: 2 }));
    lane(2);
    lane(3);
    m.push(item(m.length, CMD.DO_JUMP, 0, 0, 0, { frame: 2, param1: 2, param2: 1 }), rtl);
    const [a, b] = splitRoute(m, 2);
    // The first share keeps both (the closing rows go to every share).
    const ja = a.filter((x) => x.command === CMD.DO_JUMP);
    expect(ja).toHaveLength(2);
    expect(a[ja[0].param1]).toMatchObject({ command: CMD.NAV_WAYPOINT, x: m[4].x, y: m[4].y });
    expect(a[ja[1].param1]).toMatchObject({ command: CMD.NAV_WAYPOINT, x: m[2].x, y: m[2].y });
    expect(b.some((x) => x.command === CMD.DO_JUMP)).toBe(false);
  });

  it("carries settings in the order they last came", () => {
    const m: MissionItem[] = [home, takeoff];
    const after = [item(0, 206, 0, 0, 0, { frame: 2, param1: 10 }), item(0, CMD.DO_CHANGE_SPEED, 0, 0, 0, { frame: 2, param2: 8 }), item(0, 206, 0, 0, 0, { frame: 2, param1: 5 })];
    for (let k = 0; k < 6; k++) {
      const [a, b] = k % 2 === 0 ? [0, 300] : [300, 0];
      m.push(wp(m.length, k * 30, a), wp(m.length + 1, k * 30, b));
      if (after[k]) m.push({ ...after[k], seq: m.length });
    }
    const b = splitRoute(m, 2)[1];
    // The camera changed again after the speed, so the speed comes first.
    expect(b.slice(2, 4).map((x) => [x.command, x.param1 || x.param2])).toEqual([
      [CMD.DO_CHANGE_SPEED, 8],
      [206, 5],
    ]);
  });

  it("finds a crossing between whole seconds", () => {
    // Two vehicles at 20 m, crossing at right angles at 30 m/s, 0.5 s off the second.
    const p = (e: number, n: number, t: number) => {
      const [lat, lon] = f.from(e, n);
      return { t, lat, lon, alt: 20 };
    };
    const a = [p(-15, 0, 0), p(15, 0, 1)];
    const b = [p(0, -15, 0), p(0, 15, 1)];
    const r = separation([
      { sysid: 1, track: a },
      { sysid: 2, track: b },
    ]);
    expect(r[0].dist).toBeLessThan(0.01);
    expect(r[0].t).toBeCloseTo(0.5, 3);
  });

  it("turns sea-level heights into heights above home and compares by sea level", () => {
    expect(heightAboveHome(item(1, CMD.NAV_WAYPOINT, LAT, LON, 130, { frame: 0 }), 100)).toBe(30);
    expect(heightAboveHome(item(1, CMD.NAV_WAYPOINT, LAT, LON, 30, { frame: 3 }), 100)).toBe(30);
    // Same height above their homes, but the homes are 40 m apart in height.
    const p = (e: number, alt: number) => {
      const [lat, lon] = f.from(e, 0);
      return { t: 0, lat, lon, alt };
    };
    const r = separation([
      { sysid: 1, track: [p(0, 20), { ...p(0, 20), t: 10 }], base: 100 },
      { sysid: 2, track: [p(5, 20), { ...p(5, 20), t: 10 }], base: 140 },
    ]);
    expect(r[0].dist).toBeCloseTo(Math.hypot(5, 40), 1);
  });

  it("sets the plan speed after takeoff, moving jumps down", () => {
    const m = [home, takeoff, wp(2, 0, 100), item(3, CMD.DO_JUMP, 0, 0, 0, { frame: 2, param1: 2 })];
    const out = withSpeed(m, 7, false);
    expect(out[2]).toMatchObject({ seq: 2, command: CMD.DO_CHANGE_SPEED, param1: 1, param2: 7 });
    expect(out[4].param1).toBe(3);
    expect(withSpeed(out, 9, false)).toBe(out);
    // A climb speed before the route is not the speed it flies at.
    const climb = [m[0], item(1, CMD.DO_CHANGE_SPEED, 0, 0, 0, { param1: 2, param2: 1 }), ...m.slice(1)];
    expect(withSpeed(climb, 7, false).some((it) => it.command === CMD.DO_CHANGE_SPEED && it.param1 === 1 && it.param2 === 7)).toBe(true);
  });

  it("gives a blocked vehicle no share or slot", () => {
    const m = [home, takeoff, wp(2, 0, 100, 20), wp(3, 0, 300, 20), rtl];
    const pos = (sysid: number, e: number, p: Partial<FleetVehicle> = {}) => {
      const [lat, lon] = f.from(e, -20);
      return veh({ sysid, lat, lon, has_position: true, has_home: true, home_lat: lat, home_lon: lon, ...p });
    };
    const p = planSync(m, [pos(1, 0), pos(2, 20, { health: "lost" }), pos(3, 40)], { ...SYNC_DEFAULTS, gap: 5 });
    expect(p.rows.map((r) => [r.sysid, r.slot, r.delay])).toEqual([
      [1, 0, 0],
      [3, 1, 5],
    ]);
    expect(p.left.map((l) => [l.sysid, l.blocks[0].key])).toEqual([[2, "fleetMission.check.linkLost"]]);
  });
});
