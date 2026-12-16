import { describe, expect, it } from "vitest";
import { storedTilesFor } from "./uncached";

const one = (z: number, x: number, y: number) => ({ z, x0: x, x1: x, y0: y, y1: y });

describe("storedTilesFor", () => {
  it("maps 256 px tiles one to one between the layer's zooms", () => {
    expect(storedTilesFor({ z: 14, x: 100, y: 200 }, { tileSize: 256, maxNativeZoom: 19, minNativeZoom: 0 })).toEqual(one(14, 100, 200));
  });
  it("stretches past the highest zoom", () => {
    expect(storedTilesFor({ z: 18, x: 801, y: 1603 }, { tileSize: 256, maxNativeZoom: 16, minNativeZoom: 0 })).toEqual(one(16, 200, 400));
  });
  it("uses one zoom lower for 512 px tiles", () => {
    expect(storedTilesFor({ z: 14, x: 101, y: 201 }, { tileSize: 512, maxNativeZoom: 20, minNativeZoom: 0 })).toEqual(one(13, 50, 100));
  });
  it("checks every tile shrunk into the grid tile below the lowest zoom", () => {
    // VWorld-like: lowest zoom 6; at map zoom 5 one grid tile shows 2 x 2 zoom-6 tiles.
    expect(storedTilesFor({ z: 5, x: 3, y: 7 }, { tileSize: 256, maxNativeZoom: 19, minNativeZoom: 6 })).toEqual({ z: 6, x0: 6, x1: 7, y0: 14, y1: 15 });
    // 512 px tiles start at map zoom 1, which is their zoom 0.
    expect(storedTilesFor({ z: 0, x: 0, y: 0 }, { tileSize: 512, maxNativeZoom: 20, minNativeZoom: 0 })).toEqual(one(0, 0, 0));
  });
});
