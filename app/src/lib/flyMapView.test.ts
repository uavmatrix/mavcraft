import { beforeEach, describe, expect, it } from "vitest";
import { areaRev, lastArea, rangeForZoom, resetFlyMapViews, setArea, viewKey, zoomForRange } from "./flyMapView";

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

  it("counts area changes per window, so a restored 3D camera knows it is stale", () => {
    expect(areaRev("main")).toBe(0);
    setArea("main", { center: [1, 2], zoom: 15, centered: "" });
    const at = areaRev("main");
    expect(areaRev(viewKey(true))).toBe(0);
    setArea("main", { center: [1, 3], zoom: 15, centered: "fix" });
    expect(areaRev("main")).toBe(at + 1);
    resetFlyMapViews();
    expect(areaRev("main")).toBe(0);
  });
});
