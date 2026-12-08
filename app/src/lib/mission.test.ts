import { describe, expect, it } from "vitest";
import { distanceM } from "./geo";
import { CMD, isNavWithPosition, newWaypoint, pathLength, px4MissionNeeds, renumber, withCommand } from "./mission";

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
  it("measures the path", () => {
    const items = [newWaypoint(0, 1, 0, 0), newWaypoint(1, 1, 0.001, 10)];
    expect(pathLength(items, distanceM)).toBeCloseTo(111.2, -1);
  });
});

import { legs, moveRows, waypointAfter } from "./mission";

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
  it("moves rows but never home", () => {
    const c = newWaypoint(3, 1, 1, 1);
    const out = moveRows([home, a, b, c], [3], 1);
    expect(out.map((x) => x.y)).toEqual([10.7, 1, 10.702, 10.702]);
    expect(out.map((x) => x.seq)).toEqual([0, 1, 2, 3]);
    expect(moveRows([home, a, b], [1], 0)[0]).toEqual(home);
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
