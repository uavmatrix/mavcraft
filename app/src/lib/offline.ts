// The tile store in Rust, seen from the UI: layer registration, cache limits,
// offline sets and their downloads, and ground elevation.
import { convertFileSrc } from "@tauri-apps/api/core";
import { invoke } from "./vehicleInvoke";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { inTauri } from "./core";
import { allLayers, ELEVATION_LAYER, terrarium, type Bounds, type ImportedSet, type SetLayer } from "./maps";
import { useMap3d } from "./map3d";
import { useApp } from "./store";
import type { WarmTile } from "./tileWarm";

/** Provider id of a set that holds only elevation (the map's terms forbade keeping the map). */
export const TERRAIN_ONLY = "elevation";

export interface SetSpec {
  name: string;
  provider: string;
  map_type: string;
  layers: SetLayer[];
  bounds: Bounds;
  min_zoom: number;
  max_zoom: number;
}

export interface TileSet extends SetSpec {
  id: number;
  created: number;
  planned: number;
  tiles: number;
  bytes: number;
  /** The last download got every tile the server has. */
  complete: boolean;
  downloading: boolean;
}

export interface CacheStats {
  tiles: number;
  bytes: number;
  mem_bytes: number;
  disk_limit: number;
  mem_limit: number;
}

export interface Progress {
  set_id: number;
  total: number;
  done: number;
  failed: number;
  bytes: number;
  finished: boolean;
  cancelled: boolean;
}

/** How much of an area the tile store holds (see `TileStore::coverage`). */
export interface Coverage {
  total: number;
  /** Tiles in the store, shown even without a network. */
  stored: number;
  /** Tiles a set holds, which the cache limit never removes. */
  kept: number;
}

/** An area being drawn on the map for a new set, or an existing set being edited. */
export interface Draft {
  id?: number;
  name: string;
  bounds: Bounds;
  minZoom: number;
  maxZoom: number;
  elevation: boolean;
  /** Bumped when the bounds are replaced from outside the map (use current view). */
  viewRev?: number;
}

interface OfflineStore {
  sets: TileSet[];
  stats: CacheStats | null;
  progress: Record<number, Progress>;
  draft: Draft | null;
  set: (p: Partial<OfflineStore>) => void;
}

export const useOffline = create<OfflineStore>((set) => ({
  sets: [],
  stats: null,
  progress: {},
  draft: null,
  set: (p) => set(p),
}));

/** The map's current view, kept up to date by the map (not reactive). */
export const mapView: { bounds: Bounds | null; zoom: number } = { bounds: null, zoom: 14 };

/** Start drawing a new set over the middle of the current view. */
export function startDraft(name: string) {
  const b = mapView.bounds ?? { north: 59.93, south: 59.89, east: 10.8, west: 10.7 };
  const dy = (b.north - b.south) * 0.2;
  const dx = (b.east - b.west) * 0.2;
  const z = Math.round(mapView.zoom);
  clearMapForDrawing();
  useOffline.getState().set({
    draft: {
      name,
      bounds: { north: b.north - dy, south: b.south + dy, east: b.east - dx, west: b.west + dx },
      minZoom: Math.max(0, z - 4),
      maxZoom: Math.min(18, z + 2),
      elevation: true,
    },
  });
}

/** The maps switched from 3D to 2D for drawing an area; they go back when it is done. */
let back3d: { fly?: true; plan?: true } = {};

/** Close the drawer (unless pinned) so the whole map is free for drawing, and make sure a 2D map
 *  is on screen: the area and its handles are drawn there only. */
export function clearMapForDrawing() {
  const st = useApp.getState();
  // The Fly view has no map while that is in its own window.
  if (st.view !== "plan" && (st.view !== "fly" || st.mapDetached)) st.set({ view: st.mapDetached ? "plan" : "fly" });
  if (!st.drawerPinned) st.set({ drawer: null });
  const map = useApp.getState().view === "plan" ? "plan" : "fly";
  if (useMap3d.getState()[map]) {
    back3d = { ...back3d, [map]: true };
    useMap3d.getState().set({ [map]: false });
  }
}

useOffline.subscribe((s, p) => {
  if (s.draft || !p.draft) return;
  if (back3d.fly || back3d.plan) useMap3d.getState().set(back3d);
  back3d = {};
});

export const tiles = {
  stats: () => invoke<CacheStats>("tiles_stats"),
  clearCache: () => invoke<void>("tiles_clear_cache"),
  sets: () => invoke<TileSet[]>("tiles_sets"),
  create: (spec: SetSpec) => invoke<number>("tiles_set_create", { spec }),
  update: (id: number, spec: SetSpec, download: boolean) => invoke<void>("tiles_set_update", { id, spec, download }),
  download: (id: number) => invoke<void>("tiles_set_download", { id }),
  cancel: (id: number) => invoke<void>("tiles_set_cancel", { id }),
  remove: (id: number) => invoke<void>("tiles_set_delete", { id }),
  exportSets: (ids: number[]) => invoke<string | null>("tiles_export", { ids }),
  importFile: () => invoke<number[]>("tiles_import"),
  coverage: (spec: SetSpec) => invoke<Coverage>("tiles_coverage", { spec }),
  /** Stored tiles of one layer and zoom in an x/y range, as [x, y]. */
  stored: (layer: string, z: number, x0: number, x1: number, y0: number, y1: number) => invoke<[number, number][]>("tiles_stored", { layer, z, x0, x1, y0, y1 }),
  /** Tile servers answering (false right after one could not be reached, null before any request), and a counter that changes whenever tiles are stored or removed. */
  status: () => invoke<{ online: boolean | null; rev: number }>("tiles_status"),
  /** Fetch tiles the store lacks in the background, at low priority (at most 400 a call). */
  warm: (list: WarmTile[]) => invoke<void>("tiles_warm", { tiles: list }),
};

// ------------------------------------------------------------ network

interface NetStore {
  /** False when the computer has no network, or tile servers stopped answering. */
  online: boolean;
  /** The tile store's revision: changes when tiles are stored or removed (browsing, trimming, clearing). */
  rev: number;
}

export const useNet = create<NetStore>(() => ({ online: true, rev: 0 }));

/** Online unless the browser says there is no network or the tile store saw servers fail. */
export function isOnline(browserOnline: boolean, tileServers: boolean | null): boolean {
  return browserOnline && tileServers !== false;
}

if (inTauri) {
  const poll = () => {
    void tiles
      .status()
      .catch(() => null)
      .then((st) => {
        const online = isOnline(navigator.onLine, st?.online ?? null);
        const rev = st?.rev ?? useNet.getState().rev;
        const cur = useNet.getState();
        if (online !== cur.online || rev !== cur.rev) useNet.setState({ online, rev });
      });
  };
  window.addEventListener("online", poll);
  window.addEventListener("offline", poll);
  window.setInterval(poll, 5000);
  poll();
}

export async function refreshOffline() {
  if (!inTauri) return;
  const [sets, stats] = await Promise.all([tiles.sets(), tiles.stats()]);
  useOffline.getState().set({ sets, stats });
}

export function importedSets(sets: TileSet[]): ImportedSet[] {
  return sets
    .filter((s) => s.provider === "imported" && s.layers[0])
    .map((s) => ({ id: s.id, name: s.name, key: s.layers[0].key, minZoom: s.min_zoom, maxZoom: s.max_zoom }));
}

/** Where the map loads tiles: the app's tile protocol, `<base><layer>/{z}/{x}/{y}`. */
export const tileBase = inTauri ? convertFileSrc("", "mvxtile") : "";

// Keep the tile store in step with settings: layers (with tokens) and limits.
if (inTauri) {
  let lastLayers = "";
  let lastLimits = "";
  const sync = () => {
    const s = useApp.getState().settings;
    const layers = allLayers(s);
    const lk = JSON.stringify(layers);
    if (lk !== lastLayers) {
      lastLayers = lk;
      void invoke("tiles_register", { layers }).catch(() => {});
    }
    const lim = `${s.tileCacheDiskMb}/${s.tileCacheMemMb}`;
    if (lim !== lastLimits) {
      lastLimits = lim;
      void invoke("tiles_configure", { diskMb: s.tileCacheDiskMb, memMb: s.tileCacheMemMb }).catch(() => {});
    }
  };
  sync();
  useApp.subscribe(sync);
  void refreshOffline().catch(() => {});
  void listen<Progress>("tiles-progress", (e) => {
    const p = e.payload;
    const st = useOffline.getState();
    st.set({ progress: { ...st.progress, [p.set_id]: p } });
    if (p.finished) void refreshOffline().catch(() => {});
  });
}

// ------------------------------------------------------------ elevation

const ELEV_Z = ELEVATION_LAYER.maxZoom;
const decoded = new Map<string, Promise<Float32Array | null>>();

async function elevationTile(x: number, y: number): Promise<Float32Array | null> {
  const url = inTauri
    ? `${tileBase}${ELEVATION_LAYER.key}/${ELEV_Z}/${x}/${y}`
    : ELEVATION_LAYER.url.replace("{z}", String(ELEV_Z)).replace("{x}", String(x)).replace("{y}", String(y));
  const res = await fetch(url);
  if (!res.ok) return null;
  const bmp = await createImageBitmap(await res.blob());
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
  const out = new Float32Array(bmp.width * bmp.height);
  for (let i = 0; i < out.length; i++) out[i] = terrarium(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
  return out;
}

/** Ground height from Terrain Tiles, bilinear between pixels. */
async function terrainTilesHeight(lat: number, lon: number): Promise<number | null> {
  const n = 2 ** ELEV_Z;
  const fx = ((lon + 180) / 360) * n;
  const r = (lat * Math.PI) / 180;
  const fy = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  const tx = Math.floor(fx);
  const ty = Math.floor(fy);
  if (ty < 0 || ty >= n) return null;
  const k = `${tx}/${ty}`;
  let p = decoded.get(k);
  if (p) {
    // Last used, last to go: a route can come back over its start.
    decoded.delete(k);
    decoded.set(k, p);
  } else {
    p = elevationTile(tx, ty).catch(() => null);
    decoded.set(k, p);
    // Keep about 48 decoded tiles (12 MB), what a route of 200 km goes over.
    if (decoded.size > 48) decoded.delete(decoded.keys().next().value!);
  }
  const d = await p;
  if (!d) {
    decoded.delete(k);
    return null;
  }
  const size = Math.sqrt(d.length);
  const px = Math.min(size - 1.001, Math.max(0, (fx - tx) * size - 0.5));
  const py = Math.min(size - 1.001, Math.max(0, (fy - ty) * size - 0.5));
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const ax = px - x0;
  const ay = py - y0;
  const at = (x: number, y: number) => d[y * size + x];
  return (
    at(x0, y0) * (1 - ax) * (1 - ay) + at(x0 + 1, y0) * ax * (1 - ay) + at(x0, y0 + 1) * (1 - ax) * ay + at(x0 + 1, y0 + 1) * ax * ay
  );
}

const kvCache = new Map<string, number | null>();
/** After Kartverket didn't answer, terrain tiles are used for this long before asking again. */
const KV_RETRY_MS = 30_000;
let kvRetryAt = 0;

/** For a look at the ground at thousands of points: groundElevation without Kartverket, where each is a request of its own. */
export async function quickGround(lat: number, lon: number): Promise<number | null> {
  return useApp.getState().settings.elevationProvider === "off" ? null : terrainTilesHeight(lat, lon);
}

/** Ground height in metres above sea level, from the chosen elevation provider. */
export async function groundElevation(lat: number, lon: number): Promise<number | null> {
  const provider = useApp.getState().settings.elevationProvider;
  if (provider === "off") return null;
  if (provider === "kartverket" && inTauri) {
    const k = `${lat.toFixed(5)},${lon.toFixed(5)}`;
    if (!kvCache.has(k) && Date.now() >= kvRetryAt) {
      // null = no height there (outside Norway), which is kept. No answer isn't.
      try {
        kvCache.set(k, await invoke<number | null>("elevation_kartverket", { lat, lon }));
        if (kvCache.size > 20_000) kvCache.delete(kvCache.keys().next().value!);
      } catch {
        kvRetryAt = Date.now() + KV_RETRY_MS;
      }
    }
    const v = kvCache.get(k);
    if (v !== null && v !== undefined) return v;
  }
  return terrainTilesHeight(lat, lon);
}
