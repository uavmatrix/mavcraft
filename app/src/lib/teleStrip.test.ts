import { describe, expect, it } from "vitest";
import { clearStrip, type StripBox } from "./teleStrip";

// A 1000 x 600 view with a 400 x 44 strip centred 10 px above the bottom.
const strip: StripBox = { left: 300, top: 546, width: 400, height: 44, viewW: 1000, viewH: 600 };

describe("clearStrip", () => {
  it("lifts an item that sits on the strip to just above it", () => {
    expect(clearStrip(strip, 0, 420, 580, 20, 28)).toBe(62);
  });
  it("leaves an item beside the strip alone", () => {
    expect(clearStrip(strip, 0, 24, 172, 24, 148)).toBe(24);
  });
  it("leaves everything alone when there is no strip", () => {
    expect(clearStrip(null, 0, 420, 580, 20, 28)).toBe(20);
  });
  it("leaves an item alone when the strip was dragged elsewhere", () => {
    expect(clearStrip({ ...strip, top: 40 }, 0, 420, 580, 20, 28)).toBe(20);
  });
  it("counts the log panel under the view", () => {
    // View 600 high, 100 px log panel, strip just above the log panel.
    const s = { ...strip, top: 446 };
    expect(clearStrip(s, 100, 420, 580, 20, 28)).toBe(62);
  });
});
