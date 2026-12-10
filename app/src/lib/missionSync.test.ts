import { describe, expect, it } from "vitest";
import type { FleetVehicle, MissionItem, VehicleCommands } from "./core";
import { distanceM } from "./geo";
import { CMD } from "./mission";
import { SYNC_DEFAULTS, at, buildMissions, checkVehicle, fenceBreach, localFrame, offsetRoute, planSync, raise, separation, slotOrder, splitRoute, track, trackStats } from "./missionSync";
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
    expect(out.map((x) => en(x.items[2])[0])).toEqual([0, -20]);
    expect(out[1].items[0]).toMatchObject({ x: 60, y: 11 });
  });
});

describe("track and separation", () => {
  const m = [home, takeoff, wp(2, 0, 100, 20), wp(3, 0, 300, 20), rtl];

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
