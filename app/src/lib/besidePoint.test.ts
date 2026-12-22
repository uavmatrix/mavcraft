import { describe, expect, it } from "vitest";
import { besideOf } from "./besidePoint";

const card = { w: 268, h: 190 };
const map = { w: 1200, h: 600, left: 90, right: 0 };

describe("the card beside a point", () => {
  it("stands on the side with fewer points", () => {
    expect(besideOf({ x: 600, y: 300 }, card, map, [{ x: 750, y: 300 }]).side).toBe("left");
    expect(besideOf({ x: 600, y: 300 }, card, map, [{ x: 450, y: 300 }]).side).toBe("right");
  });
  it("stays on its side while it fits there", () => {
    expect(besideOf({ x: 600, y: 300 }, card, map, [{ x: 750, y: 300 }], "right").side).toBe("right");
    expect(besideOf({ x: 1100, y: 300 }, card, map, [], "right").side).toBe("left");
  });
  it("is always whole inside the map, clear of the tools", () => {
    for (const x of [-50, 100, 400, 1190, 1400])
      for (const y of [-40, 5, 300, 595, 900]) {
        const p = besideOf({ x, y }, card, map, []);
        expect(p.left).toBeGreaterThanOrEqual(map.left);
        expect(p.left + card.w).toBeLessThanOrEqual(map.w);
        expect(p.top).toBeGreaterThanOrEqual(0);
        expect(p.top + card.h).toBeLessThanOrEqual(map.h);
      }
  });
  it("points at the point only when it is in view", () => {
    expect(besideOf({ x: 600, y: 300 }, card, map, []).line).not.toBeNull();
    expect(besideOf({ x: 600, y: -200 }, card, map, []).line).toBeNull();
  });
});
