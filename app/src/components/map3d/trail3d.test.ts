import { describe, expect, it } from "vitest";
import { placed, Trail3D, trailStep } from "./trail3d";
import type { TrailPoint } from "../../lib/trailLine";

describe("trailStep", () => {
  it("appends new points, rebuilds when replaced or trimmed", () => {
    expect(trailStep(0, 0, false)).toBe("none");
    expect(trailStep(3, 5, false)).toBe("append");
    expect(trailStep(5, 3, false)).toBe("rebuild");
    expect(trailStep(5, 5, true)).toBe("rebuild");
  });
});

describe("placed", () => {
  it("skips points without a height (a replayed log's track)", () => {
    const pts: TrailPoint[] = [[59, 10, 100], [59.1, 10], [59.2, 10, 120]];
    expect(placed(pts, 0, (lat, lon, alt) => `${lat},${lon},${alt}`)).toEqual(["59,10,100", "59.2,10,120"]);
    expect(placed(pts, 1, (lat) => lat)).toEqual([59.2]);
  });
});

describe("Trail3D", () => {
  it("draws the trail flown before it opened, then keeps up", () => {
    const drawn: number[][] = [];
    const t = new Trail3D<number>((p) => drawn.push([...p]), (lat) => lat, 250);
    const pts: TrailPoint[] = [[1, 0, 10], [2, 0, 10]];
    expect(t.sync(pts, false, 1000)).toBe(true);
    expect(drawn.at(-1)).toEqual([1, 2]);
    pts.push([3, 0, 10]);
    // Too soon after the last draw: waits.
    expect(t.sync(pts, false, 1100)).toBe(false);
    expect(t.sync(pts, false, 1300)).toBe(true);
    expect(drawn.at(-1)).toEqual([1, 2, 3]);
    // Another vehicle took over: its whole trail at once.
    expect(t.sync([[7, 0, 5]], true, 1310)).toBe(true);
    expect(drawn.at(-1)).toEqual([7]);
  });

  it("rebuilds when the list was trimmed or history put in front, even at the same length", () => {
    const drawn: number[][] = [];
    const t = new Trail3D<number>((p) => drawn.push([...p]), (lat) => lat, 0);
    const pts: TrailPoint[] = [[1, 0, 10], [2, 0, 10], [3, 0, 10]];
    t.sync(pts, false, 0);
    // Trimmed by one and grown by two between updates: longer, but the start moved.
    pts.splice(0, 1);
    pts.push([4, 0, 10], [5, 0, 10]);
    t.sync(pts, false, 1);
    expect(drawn.at(-1)).toEqual([2, 3, 4, 5]);
    // A pop-out's late snapshot put older points in front.
    pts.unshift([0, 0, 10]);
    t.sync(pts, false, 2);
    expect(drawn.at(-1)).toEqual([0, 2, 3, 4, 5]);
  });
});
