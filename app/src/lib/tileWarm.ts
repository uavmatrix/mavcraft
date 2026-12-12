// Tiles around vehicles the map isn't showing, fetched ahead in the
// background so that clicking another vehicle (on the other side of the
// world) shows its map at once instead of an empty grid.
import type { ResolvedLayer } from "./maps";

export interface WarmTile {
  layer: string;
  z: number;
  x: number;
  y: number;
}

type Layer = Pick<ResolvedLayer, "key" | "tileSize" | "maxNativeZoom" | "minNativeZoom">;

/** The zoom the map uses for the blurry backdrop under the sharp tiles. */
export const BACKDROP_MAX_ZOOM = 11;

/** The backdrop: the same map, at most zoom 11 (few tiles, quick to load). */
export function backdropOf<T extends Layer>(l: T): T {
  return { ...l, maxNativeZoom: Math.min(BACKDROP_MAX_ZOOM, l.maxNativeZoom) };
}

/** The zoom the map lands on when it jumps to a vehicle (fleetLayer follow). */
export function jumpZoom(mapZoom: number) {
  return Math.min(20, Math.max(Math.round(mapZoom), 16));
}

/**
 * The tiles one layer loads for a w × h px view centred on lat/lon at map
 * zoom z, as the map's tile layers ask for them: 512 px tiles one zoom
 * lower, zooms past the layer's range clamped to it.
 */
export function viewTiles(l: Layer, lat: number, lon: number, z: number, w: number, h: number): WarmTile[] {
  const big = l.tileSize === 512;
  const minN = Math.max(l.minNativeZoom, big ? 1 : 0);
  const uz = Math.max(minN, Math.min(z, l.maxNativeZoom)) + (big ? -1 : 0);
  if (uz < 0 || !Number.isFinite(lat) || !Number.isFinite(lon)) return [];
  const n = 2 ** uz;
  // One tile of zoom uz in screen pixels at map zoom z.
  const span = 256 * 2 ** (z - uz);
  const world = 256 * 2 ** z;
  const la = Math.max(-85.05, Math.min(85.05, lat));
  const cx = ((lon + 180) / 360) * world;
  const s = Math.sin((la * Math.PI) / 180);
  const cy = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world;
  const x0 = Math.floor((cx - w / 2) / span);
  const x1 = Math.floor((cx + w / 2) / span);
  const y0 = Math.max(0, Math.floor((cy - h / 2) / span));
  const y1 = Math.min(n - 1, Math.floor((cy + h / 2) / span));
  const out: WarmTile[] = [];
  const seen = new Set<number>();
  for (let x = x0; x <= x1; x++) {
    const wx = ((x % n) + n) % n;
    if (seen.has(wx)) continue;
    seen.add(wx);
    for (let y = y0; y <= y1; y++) out.push({ layer: l.key, z: uz, x: wx, y });
  }
  return out;
}

/** At most this many tiles per vehicle (a full HD screen at 256 px tiles is about 60). */
export const WARM_MAX_PER_VEHICLE = 120;

/**
 * The tiles to fetch ahead for one vehicle: the backdrop and the sharp
 * layers for the view the map would show after jumping to it, centre first.
 */
export function warmTilesFor(layers: { base: Layer; overlay: Layer | null }, lat: number, lon: number, mapZoom: number, w: number, h: number): WarmTile[] {
  const z = jumpZoom(mapZoom);
  const backdrop = viewTiles(backdropOf(layers.base), lat, lon, z, w, h);
  const sharp = [layers.base, layers.overlay].filter((l): l is Layer => !!l).flatMap((l) => viewTiles(l, lat, lon, z, w, h));
  // The centre first, so a cap (or a jump while warming) still covers it.
  const c = (t: WarmTile) => {
    const k = 2 ** t.z / 256 / 2 ** z;
    const world = 256 * 2 ** z;
    const s = Math.sin((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180);
    const cx = ((lon + 180) / 360) * world * k;
    const cy = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world * k;
    // Shortest way round: tiles wrap at the date line.
    const n = 2 ** t.z;
    const dx = Math.abs(t.x + 0.5 - cx);
    return Math.min(dx, n - dx) ** 2 + (t.y + 0.5 - cy) ** 2;
  };
  sharp.sort((a, b) => c(a) - c(b));
  return [...backdrop, ...sharp].slice(0, WARM_MAX_PER_VEHICLE);
}

/** One warm per vehicle until it moves a few tiles, the map zoom or the layers change. */
export function warmKey(layers: { base: Layer; overlay: Layer | null }, lat: number, lon: number, mapZoom: number) {
  const z = jumpZoom(mapZoom);
  // Cells of 4 × 4 tiles at the jump zoom.
  const n = 2 ** z / 4;
  const x = Math.floor(((lon + 180) / 360) * n);
  const s = Math.sin((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180);
  const y = Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n);
  return `${layers.base.key}|${layers.overlay?.key ?? ""}|${z}|${x}|${y}`;
}
