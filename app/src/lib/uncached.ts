// Which stored tile of a map layer covers a 256 px grid tile at map zoom z,
// matching how the map loads it (512 px tiles one zoom lower, and tiles past
// the layer's highest zoom stretched from that zoom).
import type { ResolvedLayer } from "./maps";

export function storedTileFor(c: { x: number; y: number; z: number }, l: Pick<ResolvedLayer, "tileSize" | "maxNativeZoom">): { z: number; x: number; y: number } | null {
  const off = l.tileSize === 512 ? -1 : 0;
  const z = Math.min(c.z, l.maxNativeZoom) + off;
  const shift = c.z - z;
  if (z < 0 || shift < 0) return null;
  return { z, x: Math.floor(c.x / 2 ** shift), y: Math.floor(c.y / 2 ** shift) };
}
