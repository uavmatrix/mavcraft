import { describe, expect, it } from "vitest";
import { distanceM } from "./geo";
import { CMD, isNavWithPosition, newWaypoint, pathLength, renumber, withCommand } from "./mission";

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
