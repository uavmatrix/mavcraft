import { describe, expect, it } from "vitest";
import { placeLabels } from "./labelLayout";

const o = { w: 700, h: 700, lw: 150, lh: 52, margin: 16 };
const parts = Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, x: 120 + ((i * 197) % 460), y: 250 + ((i * 83) % 200) }));

describe("placeLabels", () => {
  it.each([350, 500, 700, 1200])("keeps them apart and on the stage at %i px", (w) => {
    const got = placeLabels(parts, { ...o, w });
    expect(got).toHaveLength(9);
    for (const a of got) {
      expect(a.left).toBeGreaterThanOrEqual(o.margin - 0.01);
      expect(a.left + o.lw).toBeLessThanOrEqual(w - o.margin + 0.01);
      for (const b of got) if (a !== b) expect(Math.abs(a.left - b.left) >= o.lw - 0.01 || Math.abs(a.top - b.top) >= o.lh - 0.01).toBe(true);
    }
  });
  it("puts the upper parts above and the lower ones below", () => {
    const got = placeLabels([{ id: "top", x: 300, y: 200 }, { id: "low", x: 300, y: 500 }], o);
    expect(got.map((g) => [g.id, g.above])).toEqual([["top", true], ["low", false]]);
  });
  it("stands close to the drone on a tall stage, and never leaves it", () => {
    const two = [{ id: "top", x: 300, y: 300 }, { id: "low", x: 300, y: 400 }];
    const near = placeLabels(two, { ...o, inner: { top: 280, bottom: 420 } });
    expect(near[0].top + o.lh).toBeLessThan(280);
    expect(near[0].top).toBeGreaterThan(150);
    expect(near[1].top).toBeGreaterThan(420);
    const full = placeLabels(two, { ...o, inner: { top: 10, bottom: 690 } });
    expect(full[0].top).toBe(o.margin);
    expect(full[1].top + o.lh).toBe(o.h - o.margin);
  });
  it("keeps a part below when told to", () => {
    const got = placeLabels([{ id: "motors", x: 300, y: 200 }, { id: "low", x: 300, y: 500 }], { ...o, under: ["motors"] });
    expect(got.find((g) => g.id === "motors")!.above).toBe(false);
  });
});
