import { describe, expect, it } from "vitest";
import { minZoomFor } from "./mapZoom";

describe("minZoomFor", () => {
  it("is the smallest zoom whose world covers the larger side", () => {
    expect(minZoomFor(1024, 768)).toBe(2); // 256 * 4 = 1024
    expect(minZoomFor(1025, 10)).toBe(3); // 1025 needs 1024 * 2
    expect(minZoomFor(1080, 1920)).toBe(3); // portrait uses the height
    expect(minZoomFor(2560, 1080)).toBe(4); // ultrawide uses the width
  });

  it("never goes below zero and handles a hidden map", () => {
    expect(minZoomFor(256, 100)).toBe(0);
    expect(minZoomFor(0, 0)).toBe(0);
  });
});
