// Which stored tiles of a map layer the map draws for one 256 px grid tile at
// map zoom z, matching how the map loads them: 512 px tiles one zoom lower,
// tiles past the layer's highest zoom stretched from that zoom, and below its
// lowest zoom, that zoom's tiles shrunk (several per grid tile).
import type { ResolvedLayer } from "./maps";

export interface TileRange {
  z: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

export function storedTilesFor(c: { x: number; y: number; z: number }, l: Pick<ResolvedLayer, "tileSize" | "maxNativeZoom" | "minNativeZoom">): TileRange | null {
  const big = l.tileSize === 512;
  const off = big ? -1 : 0;
  // As the map's tile layer is set up (FlyMap tileLayer): 512 px tiles start at zoom 1.
  const minN = Math.max(l.minNativeZoom, big ? 1 : 0);
  const zc = Math.max(minN, Math.min(c.z, l.maxNativeZoom));
  const z = zc + off;
  if (z < 0) return null;
  const d = zc - c.z;
  // The grid tile's footprint at zoom zc, then in the layer's own tiles (512 px: half as many).
  const [gx0, gx1, gy0, gy1] =
    d >= 0 ? [c.x * 2 ** d, (c.x + 1) * 2 ** d - 1, c.y * 2 ** d, (c.y + 1) * 2 ** d - 1] : [Math.floor(c.x / 2 ** -d), Math.floor(c.x / 2 ** -d), Math.floor(c.y / 2 ** -d), Math.floor(c.y / 2 ** -d)];
  const k = 2 ** -off;
  return { z, x0: Math.floor(gx0 / k), x1: Math.floor(gx1 / k), y0: Math.floor(gy0 / k), y1: Math.floor(gy1 / k) };
}
