import { describe, expect, it } from "vitest";
import { distanceM } from "./geo";
import { changeCommand, CMD, isNavWithPosition, isRoutePoint, jumpLegs, returnLeg, missingTakeoff, newWaypoint, pathLength, px4MissionNeeds, renumber, spliceRows, withCommand, withTakeoff } from "./mission";
import type { MissionItem } from "./core";

describe("mission helpers", () => {
  it("renumbers items", () => {
    const items = renumber([newWaypoint(5, 1, 1, 10), newWaypoint(9, 2, 2, 10)]);
    expect(items.map((i) => i.seq)).toEqual([0, 1]);
  });
  it("RTL has no position", () => {
    const rtl = withCommand(newWaypoint(1, 59.9, 10.7, 30), CMD.NAV_RETURN_TO_LAUNCH);
    expect(isNavWithPosition(rtl)).toBe(false);
    expect(rtl.x).toBe(0);
  });
  it("knows the old camera target row as a place, not a stop", () => {
    const roi: MissionItem = { ...newWaypoint(1, 59.9, 10.7, 0), command: 201 };
    expect(isNavWithPosition(roi)).toBe(true);
    expect(isRoutePoint(roi)).toBe(false);
    expect(isNavWithPosition({ ...roi, x: 0, y: 0 })).toBe(false);
  });
  it("measures the path", () => {
    const items = [newWaypoint(0, 1, 0, 0), newWaypoint(1, 1, 0.001, 10)];
    expect(pathLength(items, distanceM)).toBeCloseTo(111.2, -1);
  });
});

import { bulkHeightRows, bulkValues, fmtDuration, heightRow, ignoresAltitude, legs, loiterRadius, missingPosition, movedTo, moveRows, newWaypointAlt, setNewWaypointAlt, skippedBySub, surfaceAlt, waypointAfter } from "./mission";

describe("the flight home a Return row adds", () => {
  const row = (command: number, x = 0, y = 0): MissionItem => ({ ...newWaypoint(0, x, y, 30), command });
  const home = newWaypoint(0, 59.9, 10.7, 0, 0);
  const wp = row(16, 59.9, 10.71);
  it("starts at the last place before the row", () => {
    expect(returnLeg([home, row(22), wp, wp, row(178), row(20)], [0, 1, 2, 3])).toEqual({ row: 5, from: 3 });
    // Rows after the Return are never flown.
    expect(returnLeg([home, row(22), wp, row(20), wp], [0, 1, 2, 4])).toEqual({ row: 3, from: 2 });
  });
  it("is none without a Return, with nothing flown before it, or after a landing", () => {
    expect(returnLeg([home, row(22), wp], [0, 1, 2])).toBeNull();
    expect(returnLeg([home, row(20)], [0])).toBeNull();
    expect(returnLeg([home, row(22), wp, row(21, 59.9, 10.72), row(20)], [0, 1, 2, 3])).toBeNull();
    expect(returnLeg([home, row(22), wp, row(21), row(20)], [0, 1, 2])).toBeNull();
  });
});

describe("waypoint grid", () => {
  const home = newWaypoint(0, 59.9, 10.7, 0, 0);
  const a = newWaypoint(1, 59.9, 10.702, 30);
  const b = newWaypoint(2, 59.901, 10.702, 50);
  it("computes legs with gradient and ETA", () => {
    const L = legs([home, a, b], 10);
    expect(L[1].dist).toBeGreaterThan(100);
    expect(L[2].dist).toBeCloseTo(111, -1);
    expect(L[2].grad).toBeCloseTo((20 / 111) * 100, -1);
    expect(L[2].az).toBeCloseTo(0, 0);
    expect(L[2].eta!).toBeGreaterThan(L[1].eta!);
  });
  it("reads the loiter radius from the right parameter", () => {
    expect(loiterRadius({ ...newWaypoint(1, 1, 1, 50), command: 31, param2: -80 })).toBe(80);
    expect(loiterRadius({ ...newWaypoint(1, 1, 1, 50), command: 18, param3: 60 })).toBe(60);
    expect(loiterRadius(newWaypoint(1, 1, 1, 50))).toBe(0);
  });
  it("compares rows in different frames by their height above home", () => {
    // Home at 585 m above sea level; a row at 583 m sea level is 2 m below it, not 583 m up.
    const h = newWaypoint(0, 59.9, 10.7, 585, 0);
    const abs = newWaypoint(1, 59.9, 10.702, 583, 0);
    const rel = newWaypoint(2, 59.901, 10.702, 18, 3);
    const L = legs([h, abs, rel], 10);
    expect(L[1].grad!).toBeCloseTo((-2 / L[1].dist!) * 100, 3);
    expect(L[2].grad!).toBeCloseTo((20 / L[2].dist!) * 100, 3);
    // A home with no spot yet: no leg (or gradient) from it.
    const L2 = legs([{ ...h, x: 0, y: 0 }, abs], 10);
    expect(L2[1].grad).toBeNull();
  });
  it("a package drop is level flight, and a VTOL take-off climbs before the first leg", () => {
    const L = legs([home, { ...newWaypoint(1, 0, 0, 30), command: 84 }, { ...a }, { ...b, command: 94, z: 0 }, newWaypoint(4, 59.902, 10.702, 30)], 10);
    expect(L[1].eta).toBeCloseTo(12, 6);
    expect(L.slice(2).map((l) => l.grad)).toEqual([0, 0, 0]);
  });
  it("gives a rover or boat no gradient and no climb time", () => {
    const air = legs([home, a, b], 10, { up: 1, down: 1 });
    const boat = legs([home, a, b], 10, { up: 1, down: 1 }, true);
    expect(boat.map((l) => l.grad)).toEqual([null, null, null]);
    expect(boat[2].dist).toBeCloseTo(air[2].dist!, 6);
    expect(boat[2].az).toBeCloseTo(air[2].az!, 6);
    // Horizontal time only: 30 m up at 1 m/s would take longer than the first leg.
    expect(boat[1].eta).toBeCloseTo(boat[1].dist! / 10, 6);
    expect(air[1].eta).toBeCloseTo(30, 6);
    expect(boat[2].eta).toBeCloseTo((boat[1].dist! + boat[2].dist!) / 10, 6);
  });
  it("rounds a duration before splitting it into minutes and seconds", () => {
    expect(fmtDuration(59.6)).toBe("1:00");
    expect(fmtDuration(119.5)).toBe("2:00");
    expect(fmtDuration(3599.7)).toBe("1:00:00");
    expect(fmtDuration(84.2)).toBe("1:24");
  });
  it("knows which vehicles ignore waypoint altitude", () => {
    expect(ignoresAltitude("ardupilot", "rover")).toBe(true);
    expect(ignoresAltitude("ardupilot", "boat")).toBe(true);
    expect(ignoresAltitude("px4", "rover")).toBe(true);
    expect(ignoresAltitude("ardupilot", "sub")).toBe(false);
    expect(ignoresAltitude("ardupilot", "copter")).toBe(false);
    expect(ignoresAltitude(undefined, "boat")).toBe(false);
    expect(newWaypointAlt({ defaultWpAlt: 30, subWpAlt: 0 }, "ardupilot", "boat")).toBe(0);
    expect(newWaypointAlt({ defaultWpAlt: 30, subWpAlt: 0 }, "ardupilot", "plane")).toBe(30);
    expect(newWaypointAlt({ defaultWpAlt: 30, subWpAlt: 0 }, null, null)).toBe(30);
  });
  it("inserts a rover or boat waypoint at 0 even after a 30 m row", () => {
    const prev = newWaypoint(1, 1, 1, 30);
    const wp = waypointAfter([home, prev], 1, 0, 3);
    expect(wp.z).toBe(30);
    expect(surfaceAlt(wp, "ardupilot", "boat").z).toBe(0);
    expect(surfaceAlt(wp, "ardupilot", "copter").z).toBe(30);
  });
  it("moves rows but never home", () => {
    const c = newWaypoint(3, 1, 1, 1);
    const out = moveRows([home, a, b, c], [3], 1);
    expect(out.map((x) => x.y)).toEqual([10.7, 1, 10.702, 10.702]);
    expect(out.map((x) => x.seq)).toEqual([0, 1, 2, 3]);
    expect(moveRows([home, a, b], [1], 0)[0]).toEqual(home);
  });
  it("moves a row up past the one before it, RTL included", () => {
    const c = newWaypoint(3, 1, 1, 1);
    const rtl = { ...newWaypoint(4, 0, 0, 0), command: CMD.NAV_RETURN_TO_LAUNCH, frame: 2 };
    const out = moveRows([home, a, b, c, rtl], [4], 3);
    expect(out.map((x) => x.command)).toEqual([16, 16, 16, CMD.NAV_RETURN_TO_LAUNCH, 16]);
    expect(out.map((x) => x.seq)).toEqual([0, 1, 2, 3, 4]);
    // and down to the very end
    expect(moveRows([home, a, b, c], [1], 4).map((x) => x.y)).toEqual([10.7, 10.702, 1, 10.702]);
  });
  it("keeps DO_JUMP pointing at the same item after a move", () => {
    const c = newWaypoint(3, 1, 1, 1);
    const jump = { ...newWaypoint(4, 0, 0, 0), command: CMD.DO_JUMP, frame: 2, param1: 2, param2: 3 };
    const out = moveRows([home, a, b, c, jump], [3], 1);
    expect(out[4].param1).toBe(3); // b moved from 2 to 3
    expect(out[out[4].param1].y).toBe(b.y);
  });
  it("says where moved rows land, or null for a drop that changes nothing", () => {
    expect(movedTo(8, [7], 6)).toEqual([6]);
    expect(movedTo(8, [7], 7)).toBeNull();
    expect(movedTo(8, [7], 8)).toBeNull();
    expect(movedTo(8, [2], 8)).toEqual([7]);
    expect(movedTo(8, [3, 4], 1)).toEqual([1, 2]);
    expect(movedTo(8, [3, 4], 5)).toBeNull();
    expect(movedTo(8, [3], 0)).toEqual([1]); // never above home
    expect(movedTo(8, [0], 3)).toBeNull(); // home doesn't move
  });
  it("flags waypoints with no position, not land-here or RTL", () => {
    expect(missingPosition(newWaypoint(1, 0, 0, 30))).toBe(true);
    expect(missingPosition(a)).toBe(false);
    expect(missingPosition(withCommand(newWaypoint(1, 0, 0, 0), CMD.NAV_LAND))).toBe(false);
    expect(missingPosition(withCommand(newWaypoint(1, 0, 0, 0), CMD.NAV_RETURN_TO_LAUNCH))).toBe(false);
  });

  it("gives a landing the height of the ground, on every firmware that flares or slows by it", () => {
    for (const cmd of [CMD.NAV_LAND, 85]) {
      expect(withCommand(newWaypoint(1, 59.9, 10.7, 80), cmd, undefined, "ardupilot")).toMatchObject({ z: 0, frame: 3 });
      expect(withCommand(newWaypoint(1, 59.9, 10.7, 80, 10), cmd, undefined, "ardupilot")).toMatchObject({ z: 0, frame: 10 });
      // Above sea level 0 would be far under the ground: from home instead.
      expect(withCommand(newWaypoint(1, 59.9, 10.7, 680, 0), cmd, undefined, "px4")).toMatchObject({ z: 0, frame: 3 });
    }
    // INAV flies to the landing at its height; one landing turned into the other keeps its ground level.
    expect(withCommand(newWaypoint(1, 59.9, 10.7, 80), CMD.NAV_LAND, undefined, "inav").z).toBe(80);
    expect(withCommand({ ...newWaypoint(1, 59.9, 10.7, 12), command: CMD.NAV_LAND }, 85).z).toBe(12);
  });
  it("gives a landing turned into a place to fly to a height to fly at", () => {
    const land = { ...newWaypoint(2, 59.91, 10.7, 0), command: CMD.NAV_LAND };
    const home = newWaypoint(0, 59.9, 10.7, 600, 0);
    expect(changeCommand([home, newWaypoint(1, 59.9, 10.7, 90, 10), land], 2, CMD.NAV_WAYPOINT, 30)).toMatchObject({ z: 90, frame: 10 });
    expect(changeCommand([home, land], 1, CMD.NAV_WAYPOINT, 30)).toMatchObject({ z: 30, frame: 3 });
    expect(changeCommand([home, newWaypoint(1, 59.9, 10.7, 90), land], 1, CMD.NAV_LOITER_TIME, 30).z).toBe(90);
    expect(changeCommand([home, land], 1, CMD.NAV_RETURN_TO_LAUNCH, 30)).toMatchObject({ z: 0, frame: 2 });
  });
  it("puts a waypoint with nothing to go by at the fallback, never 0,0", () => {
    const bare = newWaypoint(0, 0, 0, 0);
    expect(waypointAfter([bare], 0, 30, 3).x).toBe(0);
    const w = waypointAfter([bare], 0, 30, 3, { lat: 59.91, lon: 10.75 });
    expect([w.x, w.y]).toEqual([59.91, 10.75]);
  });
  it("inserts halfway", () => {
    const w = waypointAfter([home, a, b], 1, 30, 3);
    expect(w.x).toBeCloseTo(59.9005, 4);
    expect(w.z).toBe(30);
  });
  it("says what PX4's MIS_TKO_LAND_REQ still wants", () => {
    const home = newWaypoint(0, 47.39, 8.54, 0);
    const wp = newWaypoint(1, 47.4, 8.54, 60);
    const takeoff = withCommand(newWaypoint(1, 47.391, 8.54, 40), CMD.NAV_TAKEOFF);
    const land = withCommand(newWaypoint(3, 47.39, 8.54, 0), CMD.NAV_LAND);
    expect(px4MissionNeeds(undefined, [home, wp])).toBeNull();
    expect(px4MissionNeeds(0, [home, wp])).toBeNull();
    expect(px4MissionNeeds(2, [home])).toBeNull(); // nothing planned yet
    expect(px4MissionNeeds(2, [home, wp])).toBe("landing"); // fixed-wing default
    expect(px4MissionNeeds(2, [home, wp, land])).toBeNull();
    expect(px4MissionNeeds(1, [home, wp])).toBe("takeoff");
    expect(px4MissionNeeds(3, [home, wp])).toBe("both");
    expect(px4MissionNeeds(3, [home, takeoff, wp])).toBe("landing");
    expect(px4MissionNeeds(4, [home, wp])).toBeNull();
    expect(px4MissionNeeds(4, [home, takeoff, wp])).toBe("landing");
    expect(px4MissionNeeds(4, [home, takeoff, wp, land])).toBeNull();
  });
});

describe("missingTakeoff", () => {
  const it_ = (command: number, x = 0, y = 0, z = 30, frame = 3): MissionItem => ({ seq: 0, frame, command, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z });
  const home = it_(16, 58.29, 8.29, 0, 0);
  const plan = [home, it_(16, 58.29, 8.29), it_(16, 58.293, 8.304)];
  it("flags aircraft missions that start without one", () => {
    expect(missingTakeoff(plan, "ardupilot", "copter")).toBe(true);
    expect(missingTakeoff(plan, null, null)).toBe(true);
    expect(missingTakeoff(plan, "ardupilot", "rover")).toBe(false);
    expect(missingTakeoff(plan, "px4", "copter")).toBe(false);
    expect(missingTakeoff(plan, "inav", "plane")).toBe(false);
    expect(missingTakeoff([home], "ardupilot", "copter")).toBe(false);
    // A speed change before the takeoff is fine; the first nav item counts.
    expect(missingTakeoff([home, it_(178, 0, 0, 0, 2), it_(22), ...plan.slice(1)], "ardupilot", "copter")).toBe(false);
  });
  it("adds a takeoff to the first waypoint's height", () => {
    const next = withTakeoff(plan, "ardupilot");
    expect(next.map((x) => x.command)).toEqual([16, 22, 16, 16]);
    expect(next[1].z).toBe(30);
    expect(next.map((x) => x.seq)).toEqual([0, 1, 2, 3]);
    expect(missingTakeoff(next, "ardupilot", "copter")).toBe(false);
  });
  it("keeps DO_JUMP on the row it pointed at", () => {
    const jump: MissionItem = { ...it_(CMD.DO_JUMP, 0, 0, 0, 2), param1: 2, param2: 3 };
    const next = withTakeoff([...plan, jump], "ardupilot");
    expect(next[4]).toMatchObject({ command: CMD.DO_JUMP, param1: 3, param2: 3 });
    expect(next[3]).toMatchObject({ x: 58.293 });
  });
});

describe("withTakeoff on a QuadPlane", () => {
  it("adds a VTOL takeoff", () => {
    const home: MissionItem = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 58.29, y: 8.29, z: 0 };
    const wp: MissionItem = { ...home, seq: 1, frame: 3, x: 58.3, z: 40 };
    expect(withTakeoff([home, wp], "ardupilot", true)[1]).toMatchObject({ command: 84, z: 40 });
  });
});

describe("a speed change in the plan", () => {
  // 1 km north between the two waypoints, 40 m up on the way and down again.
  const wp = (n: number, lat: number, z: number) => newWaypoint(n, lat, 10, z);
  const speed = (type: number, v: number) => ({ ...newWaypoint(2, 0, 0, 0), frame: 2, command: 178, param1: type, param2: v });
  const plan = (type: number, v: number) => [{ ...wp(0, 60, 0), frame: 0 }, wp(1, 60, 0), speed(type, v), wp(3, 60.009, 40), wp(4, 60.018, 0)];
  const km = 1000.8;

  it("sets the cruise speed as airspeed (0) or ground speed (1)", () => {
    for (const type of [0, 1]) expect(legs(plan(type, 5), 10)[3].eta).toBeCloseTo(km / 5, 0);
  });
  it("a climb (2) or descent (3) speed leaves the cruise speed alone", () => {
    for (const type of [2, 3]) {
      const l = legs(plan(type, 1), 10);
      expect(l[3].eta).toBeCloseTo(km / 10, 0);
      expect(l[4].eta).toBeCloseTo((2 * km) / 10, 0);
    }
  });
  it("climbs and descends at the speeds set for that", () => {
    const up = legs(plan(2, 0.2), 10);
    expect(up[3].eta).toBeCloseTo(40 / 0.2, 0);
    expect(up[4].eta! - up[3].eta!).toBeCloseTo(km / 10, 0);
    const down = legs(plan(3, 0.2), 10);
    expect(down[3].eta).toBeCloseTo(km / 10, 0);
    expect(down[4].eta! - down[3].eta!).toBeCloseTo(40 / 0.2, 0);
  });
});

describe("a camera target (ROI) in the plan", () => {
  const wp = (n: number, lat: number, lon: number) => newWaypoint(n, lat, lon, 30);
  const roi = { ...wp(3, 60.01, 10), command: 195, z: 0 };
  const plan = [{ ...wp(0, 60, 10), frame: 0, z: 100 }, wp(1, 60.001, 10), roi, wp(3, 60.002, 10)];

  it("adds nothing to the route's length", () => {
    expect(pathLength(plan)).toBeCloseTo(222.4, 0);
  });
  it("is no leg: the next waypoint is measured from the one before it", () => {
    const l = legs(plan, 10);
    expect(l[2]).toMatchObject({ dist: null, az: null, grad: null });
    expect(l[3].dist).toBeCloseTo(111.2, 0);
    expect(l[3].az).toBeCloseTo(0, 1);
    expect(l[3].grad).toBeCloseTo(0, 5);
  });
  it("a new waypoint after it goes between the waypoints around it", () => {
    expect(waypointAfter(plan, 2, 30, 3).x).toBeCloseTo(60.0015, 6);
  });
});

describe("spliceRows", () => {
  const wp = (n: number) => newWaypoint(0, n, n, 30);
  const jump = (to: number): MissionItem => ({ ...newWaypoint(0, 0, 0, 0, 2), command: CMD.DO_JUMP, param1: to, param2: 2 });
  // Home, waypoints 1 to 4, then a jump.
  const plan = (to: number) => renumber([wp(9), wp(1), wp(2), wp(3), wp(4), jump(to)]);
  /** Where the plan's jump goes, by the waypoint there. */
  const target = (m: MissionItem[]) => m[m.find((it) => it.command === CMD.DO_JUMP)!.param1].x;

  it("inserted rows push the jump's target down", () => {
    const m = spliceRows(plan(3), 2, 0, [wp(20), wp(21)]);
    expect(m.map((it) => it.seq)).toEqual(m.map((_, i) => i));
    expect(m.map((it) => it.x)).toEqual([9, 1, 20, 21, 2, 3, 4, 0]);
    expect(target(m)).toBe(3);
  });
  it("rows inserted after the target leave it alone", () => {
    expect(target(spliceRows(plan(1), 3, 0, [wp(20)]))).toBe(1);
  });
  it("removed rows pull the target up", () => {
    expect(target(spliceRows(plan(4), 1, 2, []))).toBe(4);
  });
  it("replacing a block keeps a jump to its first row there, and later targets on their rows", () => {
    expect(target(spliceRows(plan(2), 2, 2, [wp(20), wp(21), wp(22)]))).toBe(20);
    expect(target(spliceRows(plan(4), 2, 2, [wp(20), wp(21), wp(22)]))).toBe(4);
    // Its place is gone: the last of the new rows.
    expect(target(spliceRows(plan(3), 2, 2, [wp(20)]))).toBe(20);
  });
  it("rows added between the old ones leave jumps on the row they were on", () => {
    // Waypoints 2 and 3 stay, with 20 to 22 put in around them.
    const rows = [wp(20), wp(2), wp(21), wp(22), wp(3)];
    for (const to of [1, 2, 3, 4]) expect(target(spliceRows(plan(to), 2, 2, rows, [1, 4]))).toBe(to);
    // A jump inside the block follows too.
    const inside = renumber([wp(9), wp(1), wp(2), jump(2), wp(3)]);
    expect(target(spliceRows(inside, 1, 3, [wp(1), wp(20), wp(2), jump(2)], [0, 2, 3]))).toBe(2);
  });
  it("never touches home, jumps in the new rows, or a target outside the plan", () => {
    expect(spliceRows(plan(1), 0, 1, [])[0].x).toBe(9);
    expect(spliceRows(plan(1), 1, 0, [jump(4)])[1].param1).toBe(4);
    expect(spliceRows(plan(40), 1, 1, [])[4].param1).toBe(40);
  });
});

describe("height of an inserted waypoint", () => {
  const home = { ...newWaypoint(0, 60, 10, 120), frame: 0 };
  const amsl = { ...newWaypoint(1, 60.001, 10, 600), frame: 0 };
  const land = { ...newWaypoint(2, 60.002, 10, 0), command: CMD.NAV_LAND };
  it("comes with the frame of the row it is taken from", () => {
    expect(waypointAfter([home, amsl], 1, 30, 3)).toMatchObject({ z: 600, frame: 0 });
  });
  it("skips a landing, a package drop and home", () => {
    expect(waypointAfter([home, amsl, land], 2, 30, 3)).toMatchObject({ z: 600, frame: 0 });
    expect(waypointAfter([home, amsl, { ...land, command: 94 }], 2, 30, 3)).toMatchObject({ z: 600, frame: 0 });
    expect(waypointAfter([home, land], 1, 30, 3)).toMatchObject({ z: 30, frame: 3 });
    expect(heightRow([home, amsl, land], 2)).toBe(1);
    expect(heightRow([home, land], 1)).toBeNull();
  });
});

describe("bulkValues", () => {
  const items = renumber([{ ...newWaypoint(0, 60, 10, 120), frame: 0 }, { ...newWaypoint(1, 0, 0, 25), command: CMD.NAV_TAKEOFF }, newWaypoint(2, 60.1, 10, 40), newWaypoint(3, 60.2, 10, 50)]);
  it("leaves home's height above sea level out", () => {
    expect(bulkValues(items, [0, 2, 3])).toEqual({ alt: 40, command: CMD.NAV_WAYPOINT });
  });
  it("has no command when the rows differ, so any can be picked for all", () => {
    expect(bulkValues(items, [1, 2])).toEqual({ alt: 25, command: null });
  });
  it("skips rows with no height", () => {
    const m = [...items, { ...newWaypoint(4, 0, 0, 0, 2), command: CMD.NAV_RETURN_TO_LAUNCH }];
    expect(bulkValues(m, [4, 3])).toEqual({ alt: 50, command: null });
    expect(bulkValues(m, [4])).toEqual({ alt: null, command: CMD.NAV_RETURN_TO_LAUNCH });
  });
});

describe("bulkHeightRows", () => {
  const land = { ...newWaypoint(4, 60.3, 10, 0), command: CMD.NAV_LAND };
  const roi = { ...newWaypoint(5, 60.3, 10, 2), command: 195 };
  const items = renumber([{ ...newWaypoint(0, 60, 10, 120), frame: 0 }, { ...newWaypoint(1, 0, 0, 25), command: CMD.NAV_TAKEOFF }, newWaypoint(2, 60.1, 10, 40), { ...newWaypoint(3, 0, 0, 0, 2), command: CMD.DO_CHANGE_SPEED }, roi, land, { ...land, command: 85 }]);
  it("leaves a landing on the ground and a camera target where it is", () => {
    expect(bulkHeightRows(items, [0, 1, 2, 3, 4, 5, 6])).toEqual([1, 2]);
    expect(bulkValues(items, [5, 2]).alt).toBe(40);
  });
  it("gives it to a change of height on the way", () => {
    const change = { ...newWaypoint(3, 0, 0, 60, 2), command: 113 };
    expect(bulkHeightRows(renumber([items[0], items[2], change, roi, land]), [1, 2, 3, 4])).toEqual([1, 2]);
  });
  it("changes them when they are all that is picked", () => {
    expect(bulkHeightRows(items, [5, 6])).toEqual([5, 6]);
    expect(bulkHeightRows(items, [3, 4])).toEqual([4]);
  });
  it("counts an INAV landing's height as one to fly at", () => {
    expect(bulkHeightRows(items, [2, 5], "inav")).toEqual([2, 5]);
  });
});

describe("jumpLegs", () => {
  const row = (command: number, param1 = 0, param2 = 0): MissionItem => ({ seq: 0, frame: 3, command, param1, param2, param3: 0, param4: 0, x: 0, y: 0, z: 0 });
  const wp = row(CMD.NAV_WAYPOINT);
  const jump = (to: number, times: number) => row(CMD.DO_JUMP, to, times);
  const legs = (items: MissionItem[]) => jumpLegs(items, items.flatMap((it, i) => (it.command === CMD.NAV_WAYPOINT ? [i] : [])));

  it("goes from the last place before the jump to the first one at its target", () => {
    expect(legs([wp, wp, wp, wp, jump(1, 3), wp])).toEqual([{ row: 4, from: 3, to: 1 }]);
    // Row 1 has no place of its own: on to row 2.
    expect(legs([wp, row(178), wp, wp, row(178), jump(1, -1)])).toEqual([{ row: 5, from: 3, to: 2 }]);
  });

  it("goes past a take-off to the waypoint after it", () => {
    const plan = [wp, row(CMD.NAV_TAKEOFF), wp, wp, jump(1, 3), wp];
    // A take-off has a place on the map: where the vehicle was.
    expect(jumpLegs(plan, [0, 1, 2, 3, 5])).toEqual([{ row: 4, from: 3, to: 2 }]);
  });

  it("leaves out jumps that add no leg", () => {
    expect(legs([wp, wp, wp, jump(1, 0)])).toEqual([]);
    expect(legs([wp, wp, jump(1, 5)])).toEqual([]);
    expect(legs([wp, wp, wp, jump(9, 5)])).toEqual([]);
    expect(legs([wp, wp, wp, jump(4, 5), wp])).toEqual([]);
    expect(legs([wp, wp, wp, row(CMD.NAV_RETURN_TO_LAUNCH), jump(1, 5)])).toEqual([]);
    expect(legs([wp, wp, wp, jump(1, 5), jump(1, 5)])).toHaveLength(1);
  });
});

describe("a submarine's points", () => {
  // ArduSub skips a point over home: "Alt above home must be negative".
  const at = (z: number, frame = 3, command = 16) => ({ seq: 0, frame, command, param1: 0, param2: 0, param3: 0, param4: 0, x: 48, y: 15, z }) as MissionItem;
  it("start at the surface, not at the height aircraft get", () => {
    const set = { defaultWpAlt: 30, subWpAlt: 0 };
    expect(newWaypointAlt(set, "ardupilot", "sub")).toBe(0);
    // Its depth is its own: the next copter still gets 30 m.
    const deep = { ...set, ...setNewWaypointAlt(-10, "ardupilot", "sub") };
    expect(newWaypointAlt(deep, "ardupilot", "sub")).toBe(-10);
    expect(newWaypointAlt(deep, "ardupilot", "copter")).toBe(30);
    expect(setNewWaypointAlt(20, "ardupilot", "sub")).toEqual({ subWpAlt: 0 });
    expect(setNewWaypointAlt(20, "ardupilot", "copter")).toEqual({ defaultWpAlt: 20 });
    expect(surfaceAlt(at(30), "ardupilot", "sub").z).toBe(0);
    expect(surfaceAlt(at(-10), "ardupilot", "sub").z).toBe(-10);
    // Over the bottom (frame 10), where ArduSub wants a height.
    expect(surfaceAlt(at(5, 10), "ardupilot", "sub").z).toBe(5);
  });
  it("are named when it would skip them", () => {
    // Over home, at a height above sea level, under the bottom; a camera target is none of its points.
    const items = [at(100, 0), at(30), at(0), at(-10), at(5, 10), at(2, 6), at(30, 3, 195), at(-5, 0), at(-5, 10)];
    expect(skippedBySub(items, "ardupilot", "sub")).toEqual([1, 5, 7, 8]);
    expect(skippedBySub(items, "ardupilot", "copter")).toEqual([]);
  });
});
