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

describe("the map past the date line", () => {
  const raw = import.meta.glob("../components/{FlyMap.tsx,mapToolsLayer.ts}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  // Else a waypoint placed after a drag round the world gets a longitude like -426, which vehicles refuse.
  it("comes back to the world the plan is on, and its menu gives a real longitude", () => {
    expect(raw["../components/FlyMap.tsx"]).toMatch(/L\.map\(.*worldCopyJump: true/);
    expect(raw["../components/mapToolsLayer.ts"]).not.toMatch(/lon: e\.latlng\.lng/);
  });
});
