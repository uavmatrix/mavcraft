// Offline maps for a mission: the area a mission needs (its waypoints plus a
// margin), an offline area drawn from it, and how much of that area's map and
// elevation the tile store already holds, for Plan and the preflight check.
import { create } from "zustand";
import { inTauri, type MissionItem } from "./core";
import { ELEVATION_SET_LAYER, MAX_SET_TILES, countTiles, resolveMap, setLayer, type Bounds, type MapSettings, type SetLayer } from "./maps";
import { vehicleHome, vehicleHomeKey, withVehicleHome } from "./homeItem";
import { isNavWithPosition } from "./mission";
import { clearMapForDrawing, importedSets, tiles, useNet, useOffline, type Draft, type TileSet } from "./offline";
import { useApp } from "./store";

/** Room around the mission, metres: turns, wind drift, a loiter or a go-around. */
export const MISSION_MARGIN_M = 500;
/** Zooms "Cache this mission" asks for: overview down to street level. */
export const MISSION_MIN_ZOOM = 10;
export const MISSION_MAX_ZOOM = 18;
/** The highest zoom the preflight check asks to be cached: enough to fly by. */
export const CHECK_MAX_ZOOM = 16;
/** Never offer less than this as the highest zoom when a big mission is cut down to fit. */
const FLOOR_MAX_ZOOM = 13;
/** Coverage at or above this counts as cached: open sea and the like have no tiles at all. */
export const CACHED_SHARE = 0.98;

const M_PER_DEG = 111_320;

/** Loiter radius of a mission row, m. */
function loiterRadius(it: MissionItem): number {
  if (it.command === 31) return Math.abs(it.param2);
  if (it.command === 17 || it.command === 18 || it.command === 19) return Math.abs(it.param3);
  return 0;
}

/** The box around every positioned mission item (home included, the vehicle's when the plan has none), grown by `marginM`
 *  plus the largest loiter radius. Null when the mission has no positions. */
export function missionBounds(items: MissionItem[], marginM = MISSION_MARGIN_M, home = vehicleHome()): Bounds | null {
  let n = -90;
  let s = 90;
  let e = -180;
  let w = 180;
  let r = 0;
  let any = false;
  for (const it of withVehicleHome(items, home)) {
    if (!isNavWithPosition(it)) continue;
    any = true;
    n = Math.max(n, it.x);
    s = Math.min(s, it.x);
    e = Math.max(e, it.y);
    w = Math.min(w, it.y);
    r = Math.max(r, loiterRadius(it));
  }
  if (!any) return null;
  const m = marginM + r;
  const dLat = m / M_PER_DEG;
  // Longitude degrees shrink towards the poles; use the side nearer the pole.
  const k = Math.max(0.01, Math.cos((Math.max(Math.abs(n), Math.abs(s)) * Math.PI) / 180));
  const dLon = m / (M_PER_DEG * k);
  return {
    north: Math.min(85, n + dLat),
    south: Math.max(-85, s - dLat),
    east: Math.min(180, e + dLon),
    west: Math.max(-180, w - dLon),
  };
}

/** The highest zoom from `want` down that keeps the area within the set limit. */
export function fitMaxZoom(b: Bounds, minZoom: number, want: number, layers: SetLayer[], limit = MAX_SET_TILES): number {
  for (let z = want; z > FLOOR_MAX_ZOOM; z--) if (countTiles(b, minZoom, z, layers) <= limit) return z;
  return FLOOR_MAX_ZOOM;
}

/** `outer` holds all of `inner`. */
export function contains(outer: Bounds, inner: Bounds): boolean {
  return outer.north >= inner.north && outer.south <= inner.south && outer.east >= inner.east && outer.west <= inner.west;
}

/** The map layers on screen that may be kept offline, or none when the provider's terms forbid it. */
export function offlineMapLayers(s: MapSettings, sets: TileSet[]): { layers: SetLayer[]; allowed: boolean; imported: boolean } {
  if (s.mapProvider.startsWith("imported:")) return { layers: [], allowed: true, imported: true };
  const m = resolveMap(s, importedSets(sets));
  if (!m.offline || m.problem || !m.base) return { layers: [], allowed: false, imported: false };
  return { layers: [setLayer(m.base), ...(m.overlay ? [setLayer(m.overlay)] : [])], allowed: true, imported: false };
}

/** A finished set that holds the whole area for this layer, up to `maxZoom`. */
export function setCovers(sets: TileSet[], b: Bounds, key: string, maxZoom: number): boolean {
  return sets.some((x) => x.complete && !x.downloading && x.max_zoom >= maxZoom && x.min_zoom <= MISSION_MIN_ZOOM && x.layers.some((l) => l.key === key) && contains(x.bounds, b));
}

/** Open an offline area over the mission, ready to download. Returns false without a mission. */
export function draftMissionArea(items: MissionItem[], name: string): boolean {
  const b = missionBounds(items);
  if (!b) return false;
  const s = useApp.getState().settings;
  const { layers, allowed } = offlineMapLayers(s, useOffline.getState().sets);
  const all = [...(allowed ? layers : []), ELEVATION_SET_LAYER];
  const draft: Draft = {
    name,
    bounds: b,
    minZoom: MISSION_MIN_ZOOM,
    maxZoom: fitMaxZoom(b, MISSION_MIN_ZOOM, MISSION_MAX_ZOOM, all),
    elevation: s.elevationProvider !== "off" || !allowed,
    viewRev: 0,
  };
  clearMapForDrawing();
  useOffline.getState().set({ draft });
  return true;
}

// ------------------------------------------------------------ coverage

export type CacheLevel = "none" | "cached" | "partial";

export interface MissionCache {
  level: CacheLevel;
  /** Share of the map tiles held (0..1); null when the map can't or needn't be checked. */
  map: number | null;
  /** Share of the elevation tiles held; null when elevation is off. */
  elevation: number | null;
  /** The map provider doesn't allow offline downloads: only what was browsed is kept. */
  mapNotAllowed: boolean;
}

export const NO_MISSION: MissionCache = { level: "none", map: null, elevation: null, mapNotAllowed: false };

/** Combine the shares into one level. */
export function cacheLevel(map: number | null, elevation: number | null): CacheLevel {
  const ok = (v: number | null) => v === null || v >= CACHED_SHARE;
  return ok(map) && ok(elevation) ? "cached" : "partial";
}

export const useMissionCache = create<MissionCache>(() => NO_MISSION);

interface CovSpec {
  bounds: Bounds;
  layers: SetLayer[];
  min: number;
  max: number;
}

async function share(c: CovSpec, sets: TileSet[]): Promise<number> {
  if (c.layers.every((l) => setCovers(sets, c.bounds, l.key, c.max))) return 1;
  const cov = await tiles.coverage({ name: "", provider: "", map_type: "", layers: c.layers, bounds: c.bounds, min_zoom: c.min, max_zoom: c.max });
  return cov.total ? cov.stored / cov.total : 1;
}

/** The map layers to check for the mission, with the zooms to check them at. */
export function mapCheckLayers(s: MapSettings, sets: TileSet[]): { layers: SetLayer[]; min: number; max: number; allowed: boolean } {
  const imp = importedSets(sets);
  const r = resolveMap(s, imp);
  if (s.mapProvider.startsWith("imported:")) {
    // An imported file may cover another place or have gaps: check its own tiles, within its zooms.
    const set = imp.find((i) => `imported:${i.id}` === s.mapProvider);
    if (!set) return { layers: [], min: MISSION_MIN_ZOOM, max: CHECK_MAX_ZOOM, allowed: true };
    const max = Math.min(CHECK_MAX_ZOOM, set.maxZoom);
    const min = Math.min(max, Math.max(MISSION_MIN_ZOOM, set.minZoom));
    return { layers: [{ key: set.key, zoom_offset: 0, max_zoom: set.maxZoom }], min, max, allowed: true };
  }
  const { layers, allowed } = offlineMapLayers(s, sets);
  if (allowed) return { layers, min: MISSION_MIN_ZOOM, max: CHECK_MAX_ZOOM, allowed };
  // Not allowed to download: judge the map (and its labels overlay) by what browsing left in the cache.
  const browsed = r.base && !r.problem ? [setLayer(r.base), ...(r.overlay ? [setLayer(r.overlay)] : [])] : [];
  return { layers: browsed, min: MISSION_MIN_ZOOM, max: CHECK_MAX_ZOOM, allowed };
}

/** Work out how much of the mission's area is cached. */
export async function computeMissionCache(): Promise<MissionCache> {
  const app = useApp.getState();
  const b = missionBounds(app.mission, MISSION_MARGIN_M, vehicleHome(app.t));
  if (!b) return NO_MISSION;
  const sets = useOffline.getState().sets;
  const s = app.settings;
  const m = mapCheckLayers(s, sets);
  const [map, elevation] = await Promise.all([
    m.layers.length ? share({ bounds: b, layers: m.layers, min: m.min, max: m.max }, sets) : Promise.resolve(null),
    s.elevationProvider !== "off" ? share({ bounds: b, layers: [ELEVATION_SET_LAYER], min: MISSION_MIN_ZOOM, max: CHECK_MAX_ZOOM }, sets) : Promise.resolve(null),
  ]);
  return { level: cacheLevel(map, elevation), map, elevation, mapNotAllowed: !m.allowed };
}

// Keep the mission's coverage up to date as the mission, the map's layers,
// sets, the network and the stored tiles (browsing, trimming, clearing) change.
if (inTauri) {
  let timer = 0;
  let seq = 0;
  let key = "";
  const refresh = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      const mine = ++seq;
      void computeMissionCache()
        .then((c) => {
          if (mine === seq) useMissionCache.setState(c, true);
        })
        .catch(() => {});
    }, 600);
  };
  // The app store changes with every telemetry update: only rework the parts whose inputs changed.
  let lastMission: unknown = null;
  let lastHome = "";
  let lastSettings: unknown = null;
  let lastSets: unknown = null;
  let missionKey = "";
  let layerKey = "";
  const check = () => {
    const a = useApp.getState();
    const o = useOffline.getState();
    const home = vehicleHomeKey(a.t);
    if (a.mission !== lastMission || home !== lastHome) {
      lastMission = a.mission;
      lastHome = home;
      missionKey = JSON.stringify(missionBounds(a.mission, MISSION_MARGIN_M, vehicleHome(a.t)));
    }
    if (a.settings !== lastSettings || o.sets !== lastSets) {
      lastSettings = a.settings;
      lastSets = o.sets;
      const m = mapCheckLayers(a.settings, o.sets);
      layerKey = JSON.stringify([m, a.settings.elevationProvider, o.sets.map((x) => [x.id, x.tiles, x.complete, x.downloading])]);
    }
    const n = useNet.getState();
    const k = `${missionKey}|${layerKey}|${n.online}|${n.rev}`;
    if (k === key) return;
    key = k;
    refresh();
  };
  useApp.subscribe(check);
  useOffline.subscribe(check);
  useNet.subscribe(check);
  check();
}
