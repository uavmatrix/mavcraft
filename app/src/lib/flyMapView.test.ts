import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { areaRev, boundsAround, centresOn, fitPadding, framed, lastArea, planInView, rangeForZoom, resetFlyMapViews, save2d, save3d, saved2d, saved3d, saveOnClose, setArea, viewKey, zoomForRange } from "./flyMapView";
import type { MissionItem } from "./core";

const view2 = { center: [59.9, 10.7] as [number, number], zoom: 15, follow: false, centered: "fix" as const, fleetFitted: true };
const view3 = { position: [3e6, 6e5, 5.5e6] as [number, number, number], heading: 1, pitch: -0.5, roll: 0, follow: null };

describe("Fly map views", () => {
  let mem: Map<string, string>;
  beforeEach(() => {
    mem = new Map();
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
  });
  afterEach(() => {
    resetFlyMapViews();
    vi.unstubAllGlobals();
  });

  it("keeps the main window's view in memory only", () => {
    save2d("main", view2);
    save3d("main", view3);
    expect(saved2d("main")).toEqual(view2);
    expect(saved3d("main")).toEqual(view3);
    expect(mem.size).toBe(0);
  });

  it("keeps the map window's view for its next opening (a new page)", () => {
    save2d("window", view2);
    save3d("window", view3);
    // What a new page finds: only local storage.
    const stored = new Map(mem);
    resetFlyMapViews();
    mem = stored;
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
    expect(saved2d("window")).toEqual(view2);
    expect(saved3d("window")).toEqual(view3);
    // 3D switched off: forgotten there too.
    save3d("window", null);
    expect(saved3d("window")).toBeNull();
  });

  it("drops the area count of a view stored by an earlier page", () => {
    save3d("window", { ...view3, areaRev: 4 });
    expect(saved3d("window")?.areaRev).toBe(4);
    const stored = new Map(mem);
    resetFlyMapViews();
    mem = stored;
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
    expect(saved3d("window")).toEqual({ ...view3, areaRev: undefined });
  });

  it("ignores a broken stored view", () => {
    mem.set("mavcraft.mapWindowView.3d", JSON.stringify({ position: [1, "x"], heading: 0 }));
    mem.set("mavcraft.mapWindowView.2d", "{not json");
    expect(saved3d("window")).toBeNull();
    expect(saved2d("window")).toBeNull();
    // Right numbers, wrong kinds elsewhere: a string "false" must not turn following on.
    mem.set("mavcraft.mapWindowView.2d", JSON.stringify({ ...view2, follow: "false" }));
    expect(saved2d("window")).toBeNull();
    mem.set("mavcraft.mapWindowView.2d", JSON.stringify({ ...view2, centered: "yes" }));
    expect(saved2d("window")).toBeNull();
    mem.set("mavcraft.mapWindowView.3d", JSON.stringify({ ...view3, follow: { heading: 1, pitch: "x", range: 5 } }));
    expect(saved3d("window")).toBeNull();
  });

  it("saves when the page goes away", () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal("window", { addEventListener: (e: string, f: () => void) => listeners.set(e, f), removeEventListener: (e: string) => listeners.delete(e) });
    const save = vi.fn();
    const stop = saveOnClose(save);
    listeners.get("pagehide")!();
    expect(save).toHaveBeenCalledOnce();
    stop();
    expect(listeners.has("pagehide")).toBe(false);
  });
});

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

  it("knows what a view covers", () => {
    // Zoom 15 at 60° N: 2.39 m a pixel, so 1000 x 500 px is about 2389 x 1194 m.
    const b = boundsAround(60, 10, 15, 1000, 500);
    expect((b.north - b.south) * 111_320).toBeCloseTo(1194, -1);
    expect((b.east - b.west) * 111_320 * 0.5).toBeCloseTo(2389, -1);
    expect((b.north + b.south) / 2).toBeCloseTo(60, 6);
    expect((b.east + b.west) / 2).toBeCloseTo(10, 6);
  });

  it("keeps a view's bounds the right way up at the end of the web map", () => {
    for (const lat of [85.02, 89, -89]) {
      const b = boundsAround(lat, 10, 18, 1000, 500);
      expect(b.north).toBeGreaterThan(b.south);
      expect(Math.max(Math.abs(b.north), Math.abs(b.south))).toBeLessThan(85.06);
    }
  });

  it("leaves half of a small map free of padding", () => {
    expect(fitPadding(1200, 70, 360)).toEqual([70, 360]);
    const [a, b] = fitPadding(380, 70, 360);
    expect(a + b).toBeCloseTo(190, 6);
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

describe("the first centring on the vehicle", () => {
  it("still comes on a map opened over an area looked at before any vehicle was there", () => {
    const area = { center: [59.9, 10.7] as [number, number], zoom: 16 };
    expect(framed({ ...area, centered: "" })).toBe(false);
    expect(framed({ ...area, centered: "fix" })).toBe(true);
  });
  it("comes once with the first fix, also when the position was there before it", () => {
    expect(centresOn("", true, 0)).toBeNull();
    expect(centresOn("", true, 3)).toBe("fix");
    expect(centresOn("est", true, 3)).toBe("fix");
    expect(centresOn("fix", true, 3)).toBeNull();
  });
  it("comes once on the last known spot without a fix", () => {
    expect(centresOn("", false, 0)).toBe("est");
    expect(centresOn("est", false, 0)).toBeNull();
    expect(centresOn("fix", false, 0)).toBeNull();
  });
  it("leaves Plan where points of the plan are on screen, but not for home, for a row without a place or for points elsewhere", () => {
    const row = (command: number, x: number) => ({ seq: 0, frame: 3, command, x, y: 10, z: 30 }) as MissionItem;
    const oslo = { contains: ([lat]: [number, number]) => lat > 59 && lat < 60 };
    expect(planInView([row(16, 59.9), row(16, 59.91)], oslo)).toBe(true);
    expect(planInView([row(16, 59.9)], oslo)).toBe(false);
    expect(planInView([row(16, 59.9), row(178, 59.91)], oslo)).toBe(false);
    expect(planInView([row(16, 59.9), row(16, 48)], oslo)).toBe(false);
  });
});
