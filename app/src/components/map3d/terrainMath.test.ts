import { describe, expect, it } from "vitest";
import { latToY, lonToX } from "../../lib/maps";
import { dragMetres, drawHeight, frame, hazeDensity, mercatorTile, sunShade, terrainZoom } from "./terrainMath";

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

  it("draws heights above the ellipsoid and stretched with the terrain", () => {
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

describe("sun shading", () => {
  const size = 8;
  /** A tile at zoom 12 whose ground rises `perPx` metres a pixel towards the east and the south. */
  const slope = (east: number, south: number) =>
    Float32Array.from({ length: size * size }, (_, i) => (i % size) * east + Math.floor(i / size) * south);
  /** Middle pixel: how far it is darkened (below 0) or lit (above 0). */
  const shade = (h: Float32Array, y: number) => {
    const px = sunShade(h, size, 12, y).slice((4 * size + 4) * 4);
    return px[0] > 100 ? px[3] : -px[3];
  };
  const north = 1400;
  const south = 4096 - 1400;

  it("leaves flat ground as it is", () => {
    expect(shade(slope(0, 0), north)).toBeCloseTo(0);
    expect(shade(new Float32Array(size * size).fill(2500), south)).toBeCloseTo(0);
  });

  it("lights slopes facing the sun and darkens the others", () => {
    // Rising to the west and north: facing the south-eastern sun of the northern half.
    expect(shade(slope(-400, -400), north)).toBeGreaterThan(0);
    expect(shade(slope(400, 400), north)).toBeLessThan(0);
    // The sun stands in the north-east on the southern half.
    expect(shade(slope(-400, 400), south)).toBeGreaterThan(0);
    expect(shade(slope(400, -400), south)).toBeLessThan(0);
  });

  it("keeps the map readable on the steepest slope", () => {
    const px = sunShade(slope(20000, 20000), size, 12, north);
    for (let i = 3; i < px.length; i += 4) expect(px[i]).toBeLessThanOrEqual(0.6 * 255 + 1);
  });
});

describe("haze", () => {
  it("is the same near the ground and thins out higher up", () => {
    expect(hazeDensity(0)).toBe(hazeDensity(1500));
    expect(hazeDensity(-50)).toBe(hazeDensity(0));
    expect(hazeDensity(4000) / hazeDensity(0)).toBeCloseTo(0.5);
    expect(hazeDensity(1e7)).toBeLessThan(1e-7);
  });
});
