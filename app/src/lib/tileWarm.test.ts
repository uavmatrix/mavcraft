import { describe, expect, it } from "vitest";
import { backdropOf, jumpZoom, viewTiles, warmKey, warmTilesFor, WARM_MAX_PER_VEHICLE } from "./tileWarm";

const osm = { key: "osm", tileSize: 256 as const, maxNativeZoom: 19, minNativeZoom: 0 };
const big = { key: "mb", tileSize: 512 as const, maxNativeZoom: 22, minNativeZoom: 0 };

// Oslo at zoom 16 is tile 34725/19063 (256 px).
const OSLO = [59.9118, 10.7509] as const;

describe("viewTiles", () => {
  it("covers the view around the centre tile", () => {
    const t = viewTiles(osm, OSLO[0], OSLO[1], 16, 256, 256);
    expect(t.every((x) => x.z === 16 && x.layer === "osm")).toBe(true);
    expect(t.some((x) => x.x === 34725 && x.y === 19063)).toBe(true);
    expect(t.length).toBeGreaterThanOrEqual(1);
    expect(t.length).toBeLessThanOrEqual(4);
  });

  it("asks 512 px layers one zoom lower, half as many across", () => {
    const a = viewTiles(osm, OSLO[0], OSLO[1], 16, 1920, 1080);
    const b = viewTiles(big, OSLO[0], OSLO[1], 16, 1920, 1080);
    expect(b[0].z).toBe(15);
    expect(b.length).toBeLessThan(a.length / 2);
  });

  it("clamps to the layer's zooms (the backdrop stays at 11)", () => {
    const t = viewTiles(backdropOf(osm), OSLO[0], OSLO[1], 17, 1920, 1080);
    expect(new Set(t.map((x) => x.z))).toEqual(new Set([11]));
    expect(t.length).toBeLessThanOrEqual(2);
  });

  it("wraps around the date line without duplicates", () => {
    const t = viewTiles(osm, 0, 179.9999, 2, 1024, 256);
    const xs = t.map((x) => x.x);
    expect(new Set(t.map((x) => `${x.x}/${x.y}`)).size).toBe(t.length);
    expect(xs).toContain(0);
    expect(xs).toContain(3);
  });
});

describe("warmTilesFor", () => {
  it("puts the backdrop and the centre first and caps the count", () => {
    const t = warmTilesFor({ base: osm, overlay: osm }, 25.03, 121.56, 18, 3840, 2160);
    expect(t.length).toBe(WARM_MAX_PER_VEHICLE);
    expect(t[0].z).toBe(11);
    const sharp = t.find((x) => x.z === 18)!;
    // Taipei at zoom 18: x 219589, y 112236.
    expect(Math.abs(sharp.x - 219589)).toBeLessThanOrEqual(1);
    expect(Math.abs(sharp.y - 112236)).toBeLessThanOrEqual(1);
  });

  it("jumps land at zoom 16 or closer", () => {
    expect(jumpZoom(4)).toBe(16);
    expect(jumpZoom(17.4)).toBe(17);
  });
});

describe("warmKey", () => {
  it("stays the same for small moves and changes for big ones", () => {
    const l = { base: osm, overlay: null };
    expect(warmKey(l, OSLO[0], OSLO[1], 16)).toBe(warmKey(l, OSLO[0] + 0.0001, OSLO[1] + 0.0001, 16));
    expect(warmKey(l, OSLO[0], OSLO[1], 16)).not.toBe(warmKey(l, OSLO[0] + 0.1, OSLO[1], 16));
  });
});

describe("warmTilesFor at the date line", () => {
  it("ranks tiles across the line as close to the centre", () => {
    const t = warmTilesFor({ base: osm, overlay: null }, 0, 179.999, 16, 1024, 512);
    const sharp = t.filter((x) => x.z === 16);
    // The four nearest: two each side of the line.
    const near = sharp.slice(0, 4).map((x) => x.x);
    expect(near).toContain(0);
    expect(near).toContain(65535);
  });
});
