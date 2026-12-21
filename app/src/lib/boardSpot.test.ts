import { describe, expect, it } from "vitest";
import { BAR, PAD, boardSpot } from "./boardSpot";

const screen = { w: 1920, h: 1000 };
/** The window as opened for one 140 x 70 gadget. */
const small = { w: 164, h: 126 };
const first = { x: PAD, y: BAR, w: 140, h: 70 };

describe("a spot in the Gadgets window", () => {
  it("grows the window for a gadget that does not fit, below the others", () => {
    const s = boardSpot(260, 120, [first], small, screen);
    expect(s).toEqual({ x: 12, y: 126, grow: { w: 284, h: 258 } });
  });

  it("uses free room in the window first, and leaves its size alone", () => {
    const s = boardSpot(260, 120, [first], { w: 800, h: 180 }, screen);
    expect(s).toEqual({ x: 164, y: 44 });
  });

  it("goes to the side when the screen is full in height", () => {
    const s = boardSpot(200, 300, [{ x: 12, y: 44, w: 200, h: 900 }], { w: 224, h: 956 }, screen);
    expect(s).toEqual({ x: 224, y: 44, grow: { w: 436, h: 956 } });
  });

  it("stays in sight on a full screen", () => {
    const s = boardSpot(200, 300, [{ x: 12, y: 44, w: 1896, h: 944 }], screen, screen);
    expect(s.grow).toBeUndefined();
    expect(s.x).toBeGreaterThanOrEqual(0);
    expect(s.y + 300).toBeLessThanOrEqual(1000);
  });
});
