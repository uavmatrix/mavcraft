// Free terrain for the 3D view: the same Terrain Tiles (terrarium PNGs) the
// app already fetches for elevation, served through the tile store so they
// are cached and work in offline areas. Cesium asks for geographic tiles; each
// one is sampled from the web-mercator elevation tile that covers it at about
// the same resolution.
import {
  Credit,
  CustomHeightmapTerrainProvider,
  GeographicTilingScheme,
} from "@cesium/engine";
import { inTauri } from "../../lib/core";
import { ELEVATION_ATTRIBUTION, ELEVATION_LAYER, terrarium } from "../../lib/maps";
import { tileBase } from "../../lib/offline";
import { geoidHeight } from "./geoid";
import { mercatorTile, terrainZoom } from "./terrainMath";

const SIZE = 33;
/** Deepest geographic level with its own heights (~600 m tiles); deeper ones are upsampled. */
export const MAX_LEVEL = 15;

/** Decoded terrarium tiles, most recently used last. */
const tiles = new Map<string, Promise<Float32Array | null>>();
const KEEP = 96;

function tileUrl(z: number, x: number, y: number) {
  return inTauri
    ? `${tileBase}${ELEVATION_LAYER.key}/${z}/${x}/${y}`
    : ELEVATION_LAYER.url.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
}

async function decode(z: number, x: number, y: number): Promise<Float32Array | null> {
  const res = await fetch(tileUrl(z, x, y));
  if (!res.ok) return null;
  const bmp = await createImageBitmap(await res.blob());
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
  const out = new Float32Array(bmp.width * bmp.height);
  for (let i = 0; i < out.length; i++) out[i] = terrarium(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
  bmp.close();
  return out;
}

export function elevationTile(z: number, x: number, y: number): Promise<Float32Array | null> {
  const k = `${z}/${x}/${y}`;
  let p = tiles.get(k);
  if (p) {
    tiles.delete(k);
  } else {
    p = decode(z, x, y).catch(() => null);
    // A failed fetch (offline, server error) must not stick: forget it so a
    // later request can try again.
    const mine = p;
    void mine.then((d) => {
      if (d === null && tiles.get(k) === mine) tiles.delete(k);
    });
  }
  tiles.set(k, p);
  if (tiles.size > KEEP) tiles.delete(tiles.keys().next().value!);
  return p;
}

/** Bilinear height at a point of a decoded tile; `fx`, `fy` are 0..1 across it. */
function sample(d: Float32Array, fx: number, fy: number): number {
  const size = Math.sqrt(d.length);
  const px = Math.min(size - 1.001, Math.max(0, fx * size - 0.5));
  const py = Math.min(size - 1.001, Math.max(0, fy * size - 0.5));
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const ax = px - x0;
  const ay = py - y0;
  const at = (x: number, y: number) => d[y * size + x];
  return at(x0, y0) * (1 - ax) * (1 - ay) + at(x0 + 1, y0) * ax * (1 - ay) + at(x0, y0 + 1) * (1 - ax) * ay + at(x0 + 1, y0 + 1) * ax * ay;
}

const scheme = new GeographicTilingScheme();

async function heights(x: number, y: number, level: number): Promise<Float32Array> {
  const r = scheme.tileXYToRectangle(x, y, level);
  const west = (r.west * 180) / Math.PI;
  const east = (r.east * 180) / Math.PI;
  const north = (r.north * 180) / Math.PI;
  const south = (r.south * 180) / Math.PI;
  const z = terrainZoom(level);
  const out = new Float32Array(SIZE * SIZE);
  // The few mercator tiles this one needs, fetched once each.
  const need = new Map<string, Promise<Float32Array | null>>();
  const where: { k: string; fx: number; fy: number; n: number }[] = [];
  for (let j = 0; j < SIZE; j++) {
    const lat = north - ((north - south) * j) / (SIZE - 1);
    for (let i = 0; i < SIZE; i++) {
      const lon = west + ((east - west) * i) / (SIZE - 1);
      const m = mercatorTile(lat, lon, z);
      const k = `${z}/${m.x}/${m.y}`;
      if (!need.has(k)) need.set(k, elevationTile(z, m.x, m.y));
      // Cesium's world is above the ellipsoid; the tiles are above sea level.
      where.push({ k, fx: m.fx, fy: m.fy, n: geoidHeight(lat, lon) });
    }
  }
  const got = new Map<string, Float32Array | null>();
  await Promise.all([...need].map(async ([k, p]) => got.set(k, await p)));
  // A tile that didn't load fails this request instead of drawing flat 0 m
  // ground: Cesium keeps showing the parent tile and asks again later.
  if ([...got.values()].some((d) => d === null)) throw new Error("elevation tile unavailable");
  where.forEach((w, i) => {
    out[i] = Math.max(-500, sample(got.get(w.k)!, w.fx, w.fy)) + w.n;
  });
  return out;
}

export function awsTerrain(): CustomHeightmapTerrainProvider {
  const p = new CustomHeightmapTerrainProvider({
    width: SIZE,
    height: SIZE,
    tilingScheme: scheme,
    credit: new Credit(ELEVATION_ATTRIBUTION),
    callback: (x, y, level) => heights(x, y, level),
  });
  // Deeper tiles are upsampled from level MAX_LEVEL instead of fetched: the
  // data has no more detail, and it keeps the number of requests down.
  (p as unknown as { getTileDataAvailable: (x: number, y: number, l: number) => boolean }).getTileDataAvailable = (_x, _y, l) => l <= MAX_LEVEL;
  return p;
}
