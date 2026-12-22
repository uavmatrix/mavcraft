import { expect, it } from "vitest";
import { ridge } from "./ridges";

it("draws the same ridge each time, from edge to edge and inside its box", () => {
  const o = { w: 1600, h: 500, top: 120, rough: 0.5 };
  const d = ridge(3, o);
  expect(ridge(3, o)).toBe(d);
  expect(ridge(4, o)).not.toBe(d);
  const pts = [...d.matchAll(/[ML]([\d.]+),([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  expect(pts[0]).toEqual([0, 500]);
  expect(pts[pts.length - 1]).toEqual([1600, 500]);
  for (const [, y] of pts) {
    expect(y).toBeGreaterThanOrEqual(120);
    expect(y).toBeLessThanOrEqual(500);
  }
});
