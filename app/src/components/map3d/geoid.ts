// Geoid height N: how far mean sea level sits above the WGS84 ellipsoid.
// The app's heights are above sea level (AMSL); Cesium's world, Cesium World
// Terrain, OSM buildings and Google's tiles are above the ellipsoid, so
// ellipsoidal = amsl + N.

import { EGM96_1DEG } from "./geoidData";

const ROWS = 181;
const COLS = 360;
let grid: Int16Array | null = null;

function load(): Int16Array {
  if (grid) return grid;
  const bin = atob(EGM96_1DEG);
  const g = new Int16Array(ROWS * COLS);
  for (let i = 0; i < g.length; i++) {
    const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    g[i] = v >= 0x8000 ? v - 0x10000 : v;
  }
  grid = g;
  return g;
}

/** EGM96 geoid height in metres at a position (bilinear on a 1° grid). */
export function geoidHeight(lat: number, lon: number): number {
  const g = load();
  const y = Math.min(ROWS - 1, Math.max(0, 90 - lat));
  const x = ((((lon + 180) % 360) + 360) % 360);
  const i = Math.min(Math.floor(y), ROWS - 2);
  const j = Math.floor(x) % COLS;
  const j2 = (j + 1) % COLS;
  const fy = y - i;
  const fx = x - Math.floor(x);
  const v = (r: number, c: number) => g[r * COLS + c] / 10;
  return (
    v(i, j) * (1 - fx) * (1 - fy) + v(i, j2) * fx * (1 - fy) + v(i + 1, j) * (1 - fx) * fy + v(i + 1, j2) * fx * fy
  );
}
