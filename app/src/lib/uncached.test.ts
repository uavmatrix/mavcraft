import { describe, expect, it } from "vitest";
import { storedTileFor } from "./uncached";

describe("storedTileFor", () => {
  it("maps 256 px tiles one to one up to the layer's highest zoom", () => {
    expect(storedTileFor({ z: 14, x: 100, y: 200 }, { tileSize: 256, maxNativeZoom: 19 })).toEqual({ z: 14, x: 100, y: 200 });
  });
  it("stretches past the highest zoom", () => {
    expect(storedTileFor({ z: 18, x: 801, y: 1603 }, { tileSize: 256, maxNativeZoom: 16 })).toEqual({ z: 16, x: 200, y: 400 });
  });
  it("uses one zoom lower for 512 px tiles", () => {
    expect(storedTileFor({ z: 14, x: 101, y: 201 }, { tileSize: 512, maxNativeZoom: 20 })).toEqual({ z: 13, x: 50, y: 100 });
  });
  it("has nothing below zoom 0", () => {
    expect(storedTileFor({ z: 0, x: 0, y: 0 }, { tileSize: 512, maxNativeZoom: 20 })).toBeNull();
  });
});
