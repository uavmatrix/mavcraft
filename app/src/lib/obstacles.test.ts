import { describe, expect, it } from "vitest";
import { clearOf, type Box } from "./obstacles";

// A view whose lower edge is at y = 600, with a 400 x 44 strip 10 px above it.
const strip: Box = { left: 300, top: 546, right: 700, bottom: 590 };
// The heading-line legend, bottom left, 24 px high, 28 px above the edge.
const legend: Box = { left: 10, top: 548, right: 460, bottom: 572 };

describe("clearOf", () => {
  it("lifts an item that sits on the strip to just above it", () => {
    expect(clearOf([strip], 600, 420, 580, 20, 28)).toBe(62);
  });
  it("leaves an item beside the strip alone", () => {
    expect(clearOf([strip], 600, 24, 172, 24, 148, 8)).toBe(24);
  });
  it("leaves everything alone when nothing is registered", () => {
    expect(clearOf([], 600, 420, 580, 20, 28)).toBe(20);
  });
  it("leaves an item alone when the strip was dragged elsewhere", () => {
    expect(clearOf([{ ...strip, top: 40, bottom: 84 }], 600, 420, 580, 20, 28)).toBe(20);
  });
  it("lifts the left stick above the legend", () => {
    expect(clearOf([legend], 600, 24, 172, 24, 148)).toBe(60);
  });
  it("clears the higher of two boxes it overlaps", () => {
    expect(clearOf([legend, strip], 600, 24, 400, 24, 148)).toBe(62);
  });
  it("works when the item's container ends above the window bottom", () => {
    // Log panel below: container floor at 500, strip just above it.
    expect(clearOf([{ ...strip, top: 446, bottom: 490 }], 500, 420, 580, 20, 28)).toBe(62);
  });
});
