import { describe, expect, it } from "vitest";
import { declutterTags } from "./labelDeclutter";

const view = { w: 800, h: 450 };

describe("declutterTags", () => {
  it("puts a lone tag right of its icon", () => {
    expect(declutterTags([{ x: 100, y: 100, w: 120, h: 16 }], view)).toEqual([{ side: "right", dy: 0, show: true }]);
  });
  it("turns a tag to the left at the right edge, so it isn't cut off", () => {
    expect(declutterTags([{ x: 760, y: 100, w: 120, h: 16 }], view)[0]).toEqual({ side: "left", dy: 0, show: true });
  });
  it("keeps two tags of nearby traffic apart and off the other icon", () => {
    // Two aircraft side by side near the horizon.
    const items = [
      { x: 300, y: 200, w: 120, h: 16 },
      { x: 330, y: 204, w: 120, h: 16 },
    ];
    const out = declutterTags(items, view);
    expect(out.every((o) => o.show)).toBe(true);
    const rect = (i: number) => {
      const it = items[i];
      const o = out[i];
      return { x: o.side === "right" ? it.x + 14 : it.x - 14 - it.w, y: it.y - it.h / 2 + o.dy, w: it.w, h: it.h };
    };
    const [a, b] = [rect(0), rect(1)];
    expect(a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y).toBe(false);
  });
  it("hides a tag that fits nowhere, keeping the nearer ones", () => {
    const pile = Array.from({ length: 12 }, () => ({ x: 400, y: 200, w: 120, h: 16 }));
    const out = declutterTags(pile, view);
    expect(out[0].show).toBe(true);
    expect(out.filter((o) => o.show).length).toBeLessThan(12);
  });
});
