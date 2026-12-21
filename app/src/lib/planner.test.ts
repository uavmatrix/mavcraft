import { afterEach, describe, expect, it, vi } from "vitest";
import { newWaypoint } from "./mission";
import { PLANNER_DEFAULTS, usePlanner, verifyHeight, withPlannerDefaults } from "./planner";
import { useApp } from "./store";

// Ground climbing 100 m for each 0.001° north of 60°.
vi.mock("./offline", async (orig) => ({ ...(await orig<typeof import("./offline")>()), groundElevation: async (lat: number) => (lat - 60) * 100_000 }));

describe("planner defaults", () => {
  const wp = newWaypoint(1, 60, 10, 30);
  it("leaves a plain waypoint alone by default", () => {
    expect(withPlannerDefaults(wp, PLANNER_DEFAULTS)).toEqual(wp);
  });
  it("sets hold time and acceptance radius", () => {
    const it2 = withPlannerDefaults(wp, { ...PLANNER_DEFAULTS, holdS: 5, acceptRadius: 3 });
    expect([it2.command, it2.param1, it2.param2]).toEqual([16, 5, 3]);
  });
  it("makes spline waypoints, with hold but no radius", () => {
    const it2 = withPlannerDefaults(wp, { ...PLANNER_DEFAULTS, spline: true, holdS: 2, acceptRadius: 3 });
    expect([it2.command, it2.param1, it2.param2]).toEqual([82, 2, 0]);
  });
  it("only touches plain waypoints", () => {
    const loiter = { ...wp, command: 17 };
    expect(withPlannerDefaults(loiter, { ...PLANNER_DEFAULTS, spline: true })).toBe(loiter);
  });
});

describe("verify height", () => {
  afterEach(() => usePlanner.setState({ verifyHeight: false }));
  // 30 m over the ground at the second row, 100 m above home's.
  const plan = () => useApp.setState({ mission: [{ ...newWaypoint(0, 60, 10, 0), frame: 0 }, newWaypoint(1, 60.001, 10, 130), newWaypoint(2, 60.002, 10, 130)] });
  it("adds only the climb from the row the height was copied from", async () => {
    usePlanner.setState({ verifyHeight: true });
    plan();
    await verifyHeight(2, 1);
    expect(useApp.getState().mission[2].z).toBe(230);
  });
  it("adds the climb from home to a new default height", async () => {
    usePlanner.setState({ verifyHeight: true });
    plan();
    useApp.setState((s) => ({ mission: s.mission.map((m, i) => (i === 2 ? { ...m, z: 30 } : m)) }));
    await verifyHeight(2);
    expect(useApp.getState().mission[2].z).toBe(230);
  });
});
