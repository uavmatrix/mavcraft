import { describe, expect, it } from "vitest";
import { newWaypoint } from "./mission";
import { PLANNER_DEFAULTS, withPlannerDefaults } from "./planner";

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
