import { describe, expect, it } from "vitest";
import { latToY, lonToX } from "../../lib/maps";
import { dragMetres, drawHeight, frame, mercatorTile, terrainZoom } from "./terrainMath";

describe("3D terrain maths", () => {
  it("picks an elevation zoom per level, at most 12", () => {
    expect(terrainZoom(0)).toBe(0);
    expect(terrainZoom(10)).toBe(8);
    expect(terrainZoom(14)).toBe(12);
    expect(terrainZoom(20)).toBe(12);
  });

  it("finds the same tile as the map's tile maths, and the spot inside it", () => {
    for (const [lat, lon, z] of [
      [59.91, 10.75, 12],
      [-33.86, 151.2, 9],
      [0, 0, 3],
    ]) {
      const t = mercatorTile(lat, lon, z);
      expect(t.x).toBe(lonToX(lon, z));
      expect(t.y).toBe(latToY(lat, z));
      expect(t.fx).toBeGreaterThanOrEqual(0);
      expect(t.fx).toBeLessThanOrEqual(1);
    }
    expect(mercatorTile(0, 0, 1)).toEqual({ x: 1, y: 1, fx: 0, fy: 0 });
  });

  it("draws heights on the source's datum and stretched with the terrain", () => {
    expect(drawHeight(100, 0, 1)).toBe(100);
    expect(drawHeight(100, 40, 1)).toBe(140);
    expect(drawHeight(100, 0, 2)).toBe(200);
  });

  it("turns a drag into whole metres", () => {
    expect(dragMetres(10, 1.26, 1)).toBe(13);
    expect(dragMetres(-10, 1, 2)).toBe(-5);
  });

  it("frames points with a minimum size", () => {
    expect(frame([])).toBeNull();
    const f = frame([{ lat: 60, lon: 10 }])!;
    expect(f.north - f.south).toBeGreaterThan(0.003);
    expect(f.east - f.west).toBeGreaterThan(0.006);
    const g = frame([
      { lat: 60, lon: 10 },
      { lat: 60.1, lon: 10.2 },
    ])!;
    expect(g.south).toBeLessThan(60);
    expect(g.east).toBeGreaterThan(10.2);
  });
});
