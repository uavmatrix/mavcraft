import { describe, expect, it } from "vitest";
import { shapeAt } from "./pluginLive";
import type { Shape } from "./pluginContent";

const base = { color: "#f00", fill: "#f00", fillOpacity: 0.2, width: 2 } as const;
const box: Shape = { ...base, kind: "poly", name: "Box", body: "text", rings: [[[0, 0], [0, 2], [2, 2], [2, 0]], [[0.5, 0.5], [0.5, 1], [1, 1], [1, 0.5]]] } as Shape;
const quiet: Shape = { ...base, kind: "poly", name: "No card", rings: [[[0, 0], [0, 3], [3, 3], [3, 0]]] } as Shape;
const line: Shape = { ...base, kind: "line", name: "Line", body: "text", rings: [[[5, 5], [5, 6]]] } as Shape;
// 100 px a degree, y down.
const px = (ll: [number, number]) => ({ x: ll[1] * 100, y: -ll[0] * 100 });

describe("finding the live shape under a click", () => {
  it("hits polygons outside their holes, and lines near the line", () => {
    const all = [quiet, box, line];
    expect(shapeAt(all, [1.5, 1.5], px)?.name).toBe("Box");
    expect(shapeAt(all, [0.7, 0.7], px)).toBeNull(); // in the hole; "No card" has no text
    expect(shapeAt(all, [2.5, 2.5], px)).toBeNull();
    expect(shapeAt(all, [5.05, 5.5], px)?.name).toBe("Line");
    expect(shapeAt(all, [5.2, 5.5], px)).toBeNull();
  });

  it("opens a card for a description alone", () => {
    const nameless: Shape = { ...base, kind: "poly", name: "", body: "Only text", rings: [[[10, 10], [10, 11], [11, 11], [11, 10]]] } as Shape;
    expect(shapeAt([nameless], [10.5, 10.5], px)?.body).toBe("Only text");
  });
});
