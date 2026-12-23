import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: () => "", Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { MissionItem } from "./core";
import { countTiles, ELEVATION_SET_LAYER, type Bounds } from "./maps";
import { CACHED_SHARE, cacheLevel, contains, fitMaxZoom, mapCheckLayers, missionBounds, offlineMapLayers, setCovers } from "./missionCache";
import { PROVIDERS, type MapType } from "./maps";
import { isOnline, type TileSet } from "./offline";
import { evaluate } from "./preflight";
import { live, useApp } from "./store";

const item = (x: number, y: number, command = 16, extra: Partial<MissionItem> = {}): MissionItem => ({
  seq: 0, frame: 3, command, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z: 30, ...extra,
});

const box: Bounds = { north: 60.01, south: 59.99, east: 10.02, west: 9.98 };

function set(p: Partial<TileSet>): TileSet {
  return {
    id: 1, name: "a", provider: "kartverket", map_type: "street", layers: [{ key: "kv", zoom_offset: 0, max_zoom: 20 }, ELEVATION_SET_LAYER],
    bounds: box, min_zoom: 10, max_zoom: 18, created: 0, planned: 10, tiles: 10, bytes: 1, complete: true, downloading: false, ...p,
  };
}

describe("mission area", () => {
  it("is null without positions", () => {
    expect(missionBounds([])).toBeNull();
    expect(missionBounds([item(0, 0, 20)])).toBeNull();
  });

  it("wraps every positioned item with the margin", () => {
    const b = missionBounds([item(60, 10), item(60.01, 10.02)], 500)!;
    const dLat = 500 / 111_320;
    expect(b.north).toBeCloseTo(60.01 + dLat, 6);
    expect(b.south).toBeCloseTo(60 - dLat, 6);
    // East-west margin is wider in degrees at 60° north: about twice.
    expect(b.east - 10.02).toBeGreaterThan(dLat * 1.9);
    expect(10 - b.west).toBeGreaterThan(dLat * 1.9);
  });

  it("reaches the vehicle's home when the plan has none", () => {
    const plan = [item(0, 0, 16, { frame: 0, z: 0 }), item(60, 10)];
    const alone = missionBounds(plan)!;
    live.t = { has_home: true, home_lat: 59.95, home_lon: 10, home_alt: 20 } as typeof live.t;
    const b = missionBounds(plan)!;
    live.t = null;
    expect(alone.south).toBeGreaterThan(59.99);
    expect(b.south).toBeCloseTo(59.95 - 500 / 111_320, 6);
    expect(b.north).toBeCloseTo(alone.north, 9);
  });

  it("adds the largest loiter radius", () => {
    const plain = missionBounds([item(60, 10)], 100)!;
    const loiter = missionBounds([item(60, 10, 31, { param2: -400 })], 100)!;
    expect(loiter.north - plain.north).toBeCloseTo(400 / 111_320, 6);
  });

  it("lowers the highest zoom of a big area to fit the set limit", () => {
    const big: Bounds = { north: 61, south: 59, east: 12, west: 8 };
    const layers = [{ key: "kv", zoom_offset: 0, max_zoom: 20 }];
    const z = fitMaxZoom(big, 10, 18, layers, 300_000);
    expect(z).toBeLessThan(18);
    expect(countTiles(big, 10, z, layers)).toBeLessThanOrEqual(300_000);
    expect(fitMaxZoom(box, 10, 18, layers, 300_000)).toBe(18);
  });
});

describe("coverage from sets", () => {
  const inner: Bounds = { north: 60.005, south: 59.995, east: 10.01, west: 9.99 };
  it("needs a finished set that holds the whole area, the layer and the zoom", () => {
    expect(contains(box, inner)).toBe(true);
    expect(contains(inner, box)).toBe(false);
    expect(setCovers([set({})], inner, "kv", 16)).toBe(true);
    expect(setCovers([set({ complete: false })], inner, "kv", 16)).toBe(false);
    expect(setCovers([set({ downloading: true })], inner, "kv", 16)).toBe(false);
    expect(setCovers([set({ max_zoom: 14 })], inner, "kv", 16)).toBe(false);
    expect(setCovers([set({})], inner, "osm", 16)).toBe(false);
    expect(setCovers([set({})], box, ELEVATION_SET_LAYER.key, 16)).toBe(true);
    expect(setCovers([set({ bounds: inner })], box, "kv", 16)).toBe(false);
  });

  it("only counts as cached when map and elevation are both there", () => {
    expect(cacheLevel(1, 1)).toBe("cached");
    expect(cacheLevel(CACHED_SHARE, null)).toBe("cached");
    expect(cacheLevel(null, null)).toBe("cached");
    expect(cacheLevel(0.5, 1)).toBe("partial");
    expect(cacheLevel(1, 0.2)).toBe("partial");
  });

  it("knows which maps may be downloaded", () => {
    const s = useApp.getState().settings;
    expect(offlineMapLayers({ ...s, mapProvider: "osm" }, []).allowed).toBe(false);
    const kv = offlineMapLayers({ ...s, mapProvider: "kartverket" }, []);
    expect(kv.allowed).toBe(true);
    expect(kv.layers.length).toBeGreaterThan(0);
    expect(offlineMapLayers({ ...s, mapProvider: "imported:3" }, []).imported).toBe(true);
  });
});

describe("layers checked for the mission", () => {
  const s = useApp.getState().settings;
  it("checks the labels overlay too on a map that can only be browsed", () => {
    const p = PROVIDERS.find((x) => !x.offline && Object.values(x.types).some((t) => t?.overlay))!;
    const type = (Object.keys(p.types) as MapType[]).find((t) => p.types[t]?.overlay)!;
    const tokens = { mapbox: "k", esri: "k", maptiler: "k", vworld: "k" };
    const m = mapCheckLayers({ ...s, mapProvider: p.id, mapType: type, mapTokens: tokens }, []);
    expect(m.allowed).toBe(false);
    expect(m.layers.length).toBe(2);
  });

  it("checks an imported file's own tiles within its zooms", () => {
    const imp = set({ id: 7, provider: "imported", layers: [{ key: "mbt-7", zoom_offset: 0, max_zoom: 14 }], min_zoom: 12, max_zoom: 14 });
    const m = mapCheckLayers({ ...s, mapProvider: "imported:7" }, [imp]);
    expect(m.layers.map((l) => l.key)).toEqual(["mbt-7"]);
    expect([m.min, m.max]).toEqual([12, 14]);
  });
});

describe("network and the preflight item", () => {
  it("is offline when the browser or the tile servers say so", () => {
    expect(isOnline(true, null)).toBe(true);
    expect(isOnline(true, true)).toBe(true);
    expect(isOnline(false, true)).toBe(false);
    expect(isOnline(true, false)).toBe(false);
  });

  const ctx = { params: {}, linkAgeOk: true };
  it("is amber without a mission and green when cached", () => {
    expect(evaluate("mapCache", null, undefined, { ...ctx }).level).toBe("unknown");
    expect(evaluate("mapCache", null, undefined, { ...ctx, mapCache: { level: "cached", map: 1, elevation: 1, mapNotAllowed: false } }).level).toBe("ok");
  });

  it("only fails a partly cached mission while offline", () => {
    const mapCache = { level: "partial" as const, map: 0.42, elevation: 1, mapNotAllowed: false };
    const online = evaluate("mapCache", null, undefined, { ...ctx, mapCache, online: true });
    expect(online.level).toBe("unknown");
    expect(online.value).toContain("42 %");
    expect(online.detail).toContain("terrain 100 %");
    expect(evaluate("mapCache", null, undefined, { ...ctx, mapCache, online: false }).level).toBe("bad");
  });
});
