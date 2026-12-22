import { describe, expect, it } from "vitest";
import { withRoom } from "./withRoom";

describe("withRoom", () => {
  it("keeps points that stand apart, the first ones first", () => {
    expect(withRoom([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 25 }], 26)).toEqual([0, 2]);
    expect(withRoom([{ x: 10, y: 0 }, { x: 0, y: 0 }], 26)).toEqual([0]);
  });
  it("sees neighbours across the zero line", () => {
    expect(withRoom([{ x: -5, y: -5 }, { x: 5, y: 5 }], 26)).toEqual([0]);
  });
  it("never keeps two too close, however many there are", () => {
    const pts = Array.from({ length: 3000 }, (_, i) => ({ x: (i * 37) % 900, y: (i * 91) % 500 }));
    const kept = withRoom(pts, 26).map((i) => pts[i]);
    for (const a of kept) for (const b of kept) if (a !== b) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(26);
  });
});
