import { beforeEach, describe, expect, it } from "vitest";
import { lastArea, rangeForZoom, resetFlyMapViews, setArea, viewKey, zoomForRange } from "./flyMapView";

describe("last area looked at", () => {
  beforeEach(resetFlyMapViews);

  it("is kept per window", () => {
    expect(lastArea(viewKey(false))).toBeNull();
    setArea(viewKey(false), { center: [60, 10], zoom: 18, centered: "fix" });
    expect(lastArea("main")?.zoom).toBe(18);
    expect(lastArea(viewKey(true))).toBeNull();
  });

  it("converts a 2D zoom to a 3D camera distance and back", () => {
    const fov = (60 * Math.PI) / 180;
    const r = rangeForZoom(17, 60, 900, fov);
    // About 0.6 m a pixel at zoom 17 at 60° N: 900 px is ~540 m tall, seen from ~470 m.
    expect(r).toBeGreaterThan(400);
    expect(r).toBeLessThan(550);
    expect(zoomForRange(r, 60, 900, fov)).toBeCloseTo(17, 6);
    // Closer is more zoomed in.
    expect(zoomForRange(r / 4, 60, 900, fov)).toBeCloseTo(19, 6);
  });
});
