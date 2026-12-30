import { describe, expect, it } from "vitest";
import { allLayers, countTiles, latToY, lonToX, resolveMap, setLayer, zoomRange, type MapSettings } from "./maps";
import { DEFAULT_SETTINGS, migrateSaved, migrateSettings } from "./store";

const base: MapSettings = {
  mapProvider: "osm",
  mapType: "street",
  mapDark: false,
  mapTokens: { mapbox: "", esri: "", maptiler: "", vworld: "" },
  mapboxAccount: "",
  mapboxStyle: "",
  customTileUrl: "",
  customTileAttribution: "",
};

describe("tile math", () => {
  it("keeps a zoom range the right way round when one end is picked past the other", () => {
    const now = { minZoom: 10, maxZoom: 14 };
    expect(zoomRange(now, { minZoom: 12 })).toEqual({ minZoom: 12, maxZoom: 14 });
    expect(zoomRange(now, { minZoom: 16 })).toEqual({ minZoom: 16, maxZoom: 16 });
    expect(zoomRange(now, { maxZoom: 8 })).toEqual({ minZoom: 8, maxZoom: 8 });
  });
  it("matches the tile store", () => {
    // Same numbers as the Rust tests.
    expect(lonToX(10.75, 10)).toBe(542);
    expect(latToY(59.91, 10)).toBe(297);
    const world = { north: 85, south: -85, east: 179.99, west: -180 };
    expect(countTiles(world, 2, 2, [{ key: "a", zoom_offset: 0, max_zoom: null }])).toBe(16);
  });

  it("counts 512 px layers one zoom down and caps elevation", () => {
    const b = { north: 59.92, south: 59.9, east: 10.76, west: 10.74 };
    const one = countTiles(b, 12, 12, [{ key: "a", zoom_offset: 0, max_zoom: null }]);
    const big = countTiles(b, 13, 13, [{ key: "b", zoom_offset: -1, max_zoom: null }]);
    expect(big).toBe(one);
    const elev = [{ key: "e", zoom_offset: 0, max_zoom: 12 }];
    expect(countTiles(b, 12, 14, elev)).toBe(one);
    // An area drawn zoomed in starts above elevation's highest zoom, and still gets that zoom.
    expect(countTiles(b, 13, 18, elev)).toBe(one);
    // Two zooms of a 512 layer that land on the same server zoom count once.
    expect(countTiles(b, 0, 1, [{ key: "b", zoom_offset: -1, max_zoom: null }])).toBe(1);
  });
});

describe("resolveMap", () => {
  it("asks for a token before showing key-based providers", () => {
    const m = resolveMap({ ...base, mapProvider: "esri", mapType: "satellite" });
    expect(m.problem).toBe("map.problems.token");
    const ok = resolveMap({ ...base, mapProvider: "esri", mapType: "hybrid", mapTokens: { ...base.mapTokens, esri: "k" } });
    expect(ok.problem).toBeNull();
    expect(ok.base?.url).toContain("token=k");
    expect(ok.overlay?.key).toBe("esri-imagery-labels");
    expect(setLayer(ok.base!).zoom_offset).toBe(-1);
  });

  it("uses a provider dark style, else darkens street maps but never satellite", () => {
    const mb = resolveMap({ ...base, mapProvider: "mapbox", mapDark: true, mapTokens: { ...base.mapTokens, mapbox: "t" } });
    expect(mb.base?.key).toBe("mapbox-dark");
    expect(mb.filterDark).toBe(false);
    expect(resolveMap({ ...base, mapDark: true }).filterDark).toBe(true);
    expect(resolveMap({ ...base, mapProvider: "usgs", mapType: "satellite", mapDark: true }).filterDark).toBe(false);
  });

  it("falls back to a type the provider has", () => {
    expect(resolveMap({ ...base, mapProvider: "kartverket", mapType: "satellite" }).type).toBe("street");
    // Mapbox's own style appears only with account and style.
    expect(resolveMap({ ...base, mapProvider: "mapbox", mapType: "custom" }).type).toBe("street");
    const own = resolveMap({ ...base, mapProvider: "mapbox", mapType: "custom", mapboxAccount: "me", mapboxStyle: "abc", mapTokens: { ...base.mapTokens, mapbox: "t" } });
    expect(own.base?.url).toContain("/styles/v1/me/abc/");
    expect(own.base?.key).toBe("mapbox-me-abc");
  });

  it("keys custom servers by URL and checks placeholders", () => {
    const a = resolveMap({ ...base, mapProvider: "custom", customTileUrl: "https://t/{zoom}/{x}/{y}.png" });
    const b = resolveMap({ ...base, mapProvider: "custom", customTileUrl: "https://u/{z}/{x}/{y}.png" });
    expect(a.problem).toBeNull();
    expect(a.base?.key).not.toBe(b.base?.key);
    expect(resolveMap({ ...base, mapProvider: "custom", customTileUrl: "https://t/x.png" }).problem).toBe("map.problems.customUrl");
  });

  it("shows imported sets from the store only", () => {
    const m = resolveMap({ ...base, mapProvider: "imported:4" }, [{ id: 4, name: "Field", key: "mb-1", minZoom: 10, maxZoom: 17 }]);
    expect(m.base).toMatchObject({ key: "mb-1", url: "", maxNativeZoom: 17 });
    expect(resolveMap({ ...base, mapProvider: "imported:5" }).problem).toBe("map.problems.missingSet");
  });
});

describe("allLayers", () => {
  it("registers key-based layers only with a key", () => {
    const l = allLayers(base);
    expect(l.find((x) => x.key === "esri-imagery")?.url).toBeNull();
    expect(l.find((x) => x.key === "osm")?.url).toContain("openstreetmap");
    expect(l.find((x) => x.key === "elev-terrarium")).toBeTruthy();
  });
});

describe("migrateSettings", () => {
  it("turns an old tile URL into a provider", () => {
    const old = { ...base, tileUrl: "https://x/{z}/{x}/{y}.png", tileAttribution: "© X" } as never;
    const m = migrateSettings(old);
    expect(m).toMatchObject({ mapProvider: "custom", customTileUrl: "https://x/{z}/{x}/{y}.png", customTileAttribution: "© X" });
    expect("tileUrl" in m).toBe(false);
    expect(migrateSettings({ ...base, tileUrl: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png" } as never).mapProvider).toBe("opentopomap");
  });
  it("turns the old SBS switch into the traffic source", () => {
    const m = migrateSettings({ ...base, adsbSource: "off", adsbSbs: true } as never);
    expect(m.adsbSource).toBe("sbs");
    expect("adsbSbs" in m).toBe(false);
    expect(migrateSettings({ ...base, adsbSource: "off", adsbSbs: false } as never).adsbSource).toBe("off");
  });
  it("drops the old legend switch so the legend starts off, and keeps a new opt-in", () => {
    const old = migrateSettings({ ...DEFAULT_SETTINGS, hlLegend: true } as never);
    expect(old.hlLegendShow).toBe(false);
    expect("hlLegend" in old).toBe(false);
    expect(migrateSettings({ ...DEFAULT_SETTINGS, hlLegendShow: true }).hlLegendShow).toBe(true);
  });
});

describe("migrateSaved", () => {
  it("leaves today's saves alone", () => {
    const raw = { adsbSource: "off", mapProvider: "osm" } as never;
    expect(migrateSaved(raw)).toBe(raw);
  });
  it("migrates old keys once, so a later save does not bring them back", () => {
    const m = migrateSaved({ adsbSbs: true, adsbSource: "off", theme: "light" } as never);
    expect(m).toMatchObject({ adsbSource: "sbs", theme: "light" });
    expect("adsbSbs" in m).toBe(false);
    // The user then picks Off: saved as Off, with nothing left to migrate again.
    const next = migrateSaved({ ...m, adsbSource: "off" });
    expect(next.adsbSource).toBe("off");
  });
  it("keeps a custom tile URL as a custom provider instead of the raw default", () => {
    const m = migrateSaved({ tileUrl: "https://x/{z}/{x}/{y}.png", mapProvider: "osm" } as never);
    expect(m).toMatchObject({ mapProvider: "custom", customTileUrl: "https://x/{z}/{x}/{y}.png" });
    expect("tileUrl" in m).toBe(false);
    // Only keys the save had or the migration set, not every default.
    expect("videoUrl" in m).toBe(false);
  });
});
