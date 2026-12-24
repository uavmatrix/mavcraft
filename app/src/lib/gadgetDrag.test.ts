import { describe, expect, it } from "vitest";
import { isDrag, resizePatch } from "./gadgetDrag";

const sources = import.meta.glob<string>("../components/Gadget*.tsx", { query: "?raw", import: "default", eager: true });

describe("dragging a gadget", () => {
  it("takes a click on a grip for a click", () => {
    expect(isDrag(0, 0)).toBe(false);
    expect(isDrag(2, -2)).toBe(false);
    expect(isDrag(0, 4)).toBe(true);
  });

  it("keeps a gadget's own spot when it is resized while a drawer has it moved aside", () => {
    const asIs = (r: { x: number; y: number }) => r;
    expect(resizePatch({ x: 1130, y: 200 }, { x: 816, y: 200 }, { w: 260, h: 90 }, asIs)).toEqual({ w: 260, h: 90 });
    expect(resizePatch({ x: 1130, y: 200 }, { x: 1130, y: 200 }, { w: 260, h: 90 }, () => ({ x: 1090.4, y: 200 }))).toEqual({ w: 260, h: 90, x: 1090, y: 200 });
  });

  it("is asked before a gadget or a group is given a new spot", () => {
    for (const f of ["Gadgets", "GadgetGroup"]) expect(sources[`../components/${f}.tsx`], f).toContain("isDrag(");
    expect(sources["../components/Gadgets.tsx"]).toContain("resizePatch(");
  });
});
