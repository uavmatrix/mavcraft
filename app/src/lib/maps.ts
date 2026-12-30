// Map providers, map types and the layers they turn into.
//
// Only sources that allow use in an app like this one are listed: open data
// (OpenStreetMap, Kartverket, USGS), or commercial services with the user's
// own API key (Mapbox, Esri, MapTiler, VWorld). Google and Bing tiles are not
// offered, because their terms forbid using the tiles outside their own SDKs.
// Offline downloads are only allowed where the provider's terms permit
// bulk downloading.
import { isolate } from "./bidi";

export type MapType = "street" | "satellite" | "hybrid" | "terrain" | "custom";
export type TokenId = "mapbox" | "esri" | "maptiler" | "vworld";
export type ElevationProvider = "terrain-tiles" | "kartverket" | "off";

export const MAP_TYPES: MapType[] = ["street", "satellite", "hybrid", "terrain", "custom"];
export const TOKENS: TokenId[] = ["mapbox", "esri", "maptiler", "vworld"];
export const ELEVATION_PROVIDERS: ElevationProvider[] = ["terrain-tiles", "kartverket", "off"];

/** One tile layer. `url` may hold {token}, {account} and {style}, which are
 *  filled from settings; {z}/{zoom}, {x}, {y} and {s} are filled per tile. */
export interface LayerTpl {
  key: string;
  url: string;
  /** 512 for services that only serve 512 px tiles (shown one zoom level down). */
  tileSize?: 256 | 512;
  /** Highest zoom the server has tiles for, in map zoom levels. */
  maxNativeZoom: number;
  minNativeZoom?: number;
}

interface TypeDef {
  base: LayerTpl;
  /** Drawn on top of `base` (labels and roads for hybrid). */
  overlay?: LayerTpl;
  /** The provider's own dark style, used when the dark map is on. */
  dark?: LayerTpl;
}

export interface ProviderDef {
  id: string;
  /** Display name (proper noun, not translated). */
  name: string;
  token?: TokenId;
  attribution: string;
  /** The provider's terms allow downloading areas for offline use. */
  offline: boolean;
  /** i18n key of a short note (coverage, terms). */
  note?: string;
  types: Partial<Record<MapType, TypeDef>>;
}

const ESRI = "https://static-map-tiles-api.arcgis.com/arcgis/rest/services/static-basemap-tiles-service/v1";
const esri = (key: string, style: string): LayerTpl => ({
  key: `esri-${key}`,
  url: `${ESRI}/${style}/static/tile/{z}/{y}/{x}?token={token}`,
  tileSize: 512,
  maxNativeZoom: 19,
});
const mapbox = (key: string, style: string): LayerTpl => ({
  key: `mapbox-${key}`,
  url: `https://api.mapbox.com/styles/v1/mapbox/${style}/tiles/512/{z}/{x}/{y}?access_token={token}`,
  tileSize: 512,
  maxNativeZoom: 20,
});
const maptiler = (id: string, ext: "png" | "jpg", max = 20): LayerTpl => ({
  key: `maptiler-${id}`,
  url: `https://api.maptiler.com/maps/${id}/256/{z}/{x}/{y}.${ext}?key={token}`,
  maxNativeZoom: max,
});
const vworld = (layer: string, ext: string): LayerTpl => ({
  key: `vworld-${layer.toLowerCase()}`,
  url: `https://api.vworld.kr/req/wmts/1.0.0/{token}/${layer}/{z}/{y}/{x}.${ext}`,
  maxNativeZoom: 19,
  minNativeZoom: 6,
});
const kartverket = (layer: string): LayerTpl => ({
  key: `kartverket-${layer}`,
  url: `https://cache.kartverket.no/v1/wmts/1.0.0/${layer}/default/webmercator/{z}/{y}/{x}.png`,
  maxNativeZoom: 18,
});
const usgs = (svc: string): LayerTpl => ({
  key: `usgs-${svc.toLowerCase()}`,
  url: `https://basemap.nationalmap.gov/arcgis/rest/services/${svc}/MapServer/tile/{z}/{y}/{x}`,
  maxNativeZoom: 16,
});

export const PROVIDERS: ProviderDef[] = [
  {
    id: "osm",
    name: "OpenStreetMap",
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    offline: false,
    note: "map.notes.osm",
    types: { street: { base: { key: "osm", url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", maxNativeZoom: 19 } } },
  },
  {
    id: "opentopomap",
    name: "OpenTopoMap",
    attribution: "© OpenStreetMap contributors, SRTM · © OpenTopoMap (CC-BY-SA)",
    offline: false,
    note: "map.notes.noBulk",
    types: { terrain: { base: { key: "opentopomap", url: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", maxNativeZoom: 17 } } },
  },
  {
    id: "kartverket",
    name: "Kartverket",
    attribution: '© <a href="https://www.kartverket.no">Kartverket</a> (CC BY 4.0)',
    offline: true,
    note: "map.notes.norway",
    types: { street: { base: kartverket("topo") }, terrain: { base: kartverket("toporaster") } },
  },
  {
    id: "usgs",
    name: "USGS National Map",
    attribution: "USGS The National Map",
    offline: true,
    note: "map.notes.usa",
    types: {
      satellite: { base: usgs("USGSImageryOnly") },
      hybrid: { base: usgs("USGSImageryTopo") },
      terrain: { base: usgs("USGSTopo") },
    },
  },
  {
    id: "esri",
    name: "Esri",
    token: "esri",
    attribution: "Powered by Esri · © Esri and its data providers",
    offline: false,
    note: "map.notes.noOffline",
    types: {
      street: { base: esri("streets", "arcgis/streets"), dark: esri("dark-gray", "arcgis/dark-gray") },
      satellite: { base: esri("imagery", "arcgis/imagery") },
      hybrid: { base: esri("imagery", "arcgis/imagery"), overlay: esri("imagery-labels", "arcgis/imagery/labels") },
      terrain: { base: esri("outdoor", "arcgis/outdoor"), dark: esri("dark-gray", "arcgis/dark-gray") },
    },
  },
  {
    id: "mapbox",
    name: "Mapbox",
    token: "mapbox",
    attribution:
      '© <a href="https://www.mapbox.com/about/maps/">Mapbox</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> <a href="https://www.mapbox.com/map-feedback/">Improve this map</a>',
    offline: false,
    note: "map.notes.noOffline",
    types: {
      street: { base: mapbox("streets", "streets-v12"), dark: mapbox("dark", "dark-v11") },
      satellite: { base: mapbox("satellite", "satellite-v9") },
      hybrid: { base: mapbox("satellite-streets", "satellite-streets-v12") },
      terrain: { base: mapbox("outdoors", "outdoors-v12"), dark: mapbox("dark", "dark-v11") },
      custom: {
        base: {
          key: "mapbox-user",
          url: "https://api.mapbox.com/styles/v1/{account}/{style}/tiles/512/{z}/{x}/{y}?access_token={token}",
          tileSize: 512,
          maxNativeZoom: 20,
        },
      },
    },
  },
  {
    id: "maptiler",
    name: "MapTiler",
    token: "maptiler",
    attribution: '© <a href="https://www.maptiler.com/copyright/">MapTiler</a> © OpenStreetMap contributors',
    offline: false,
    note: "map.notes.noOffline",
    types: {
      street: { base: maptiler("streets-v2", "png"), dark: maptiler("streets-v2-dark", "png") },
      satellite: { base: maptiler("satellite", "jpg") },
      hybrid: { base: maptiler("hybrid", "jpg") },
      terrain: { base: maptiler("outdoor-v2", "png"), dark: maptiler("streets-v2-dark", "png") },
    },
  },
  {
    id: "vworld",
    name: "VWorld",
    token: "vworld",
    attribution: "© VWorld (MOLIT)",
    offline: false,
    note: "map.notes.korea",
    types: {
      street: { base: vworld("Base", "png") },
      satellite: { base: vworld("Satellite", "jpeg") },
      hybrid: { base: vworld("Satellite", "jpeg"), overlay: vworld("Hybrid", "png") },
    },
  },
  {
    id: "custom",
    name: "Custom",
    attribution: "",
    offline: true,
    note: "map.notes.custom",
    // The URL comes from settings (customTileUrl).
    types: { custom: { base: { key: "custom", url: "", maxNativeZoom: 20 } } },
  },
];

/** The settings this module reads (a subset of the app's Settings). */
export interface MapSettings {
  mapProvider: string;
  mapType: MapType;
  mapDark: boolean;
  mapTokens: Record<TokenId, string>;
  mapboxAccount: string;
  mapboxStyle: string;
  customTileUrl: string;
  customTileAttribution: string;
}

/** An imported offline set, shown as a provider of its own. */
export interface ImportedSet {
  id: number;
  name: string;
  key: string;
  minZoom: number;
  maxZoom: number;
}

export interface ResolvedLayer {
  key: string;
  /** Upstream URL with tokens filled in; empty for tiles served only from the store. */
  url: string;
  tileSize: 256 | 512;
  maxNativeZoom: number;
  minNativeZoom: number;
}

export interface ResolvedMap {
  provider: ProviderDef | null;
  type: MapType;
  base: ResolvedLayer | null;
  overlay: ResolvedLayer | null;
  /** Dark map wanted but the provider has no dark style: darken with a filter. */
  filterDark: boolean;
  attribution: string;
  offline: boolean;
  /** Why the map can't be shown (missing token or URL), as an i18n key. */
  problem: string | null;
}

/** Short stable hash, for cache keys of user URLs. */
export function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);

export function providerById(id: string): ProviderDef | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export function providerTypes(p: ProviderDef, s: Pick<MapSettings, "mapboxAccount" | "mapboxStyle">): MapType[] {
  return MAP_TYPES.filter((t) => p.types[t] && !(p.id === "mapbox" && t === "custom" && !(s.mapboxAccount && s.mapboxStyle)));
}

function fill(tpl: LayerTpl, s: MapSettings, token: string): ResolvedLayer {
  let key = tpl.key;
  let url = tpl.url;
  if (tpl.key === "custom") {
    url = s.customTileUrl.trim();
    key = `custom-${hash(url)}`;
  }
  if (tpl.key === "mapbox-user") key = `mapbox-${slug(s.mapboxAccount)}-${slug(s.mapboxStyle)}`;
  url = url
    .replace("{token}", encodeURIComponent(token))
    .replace("{account}", encodeURIComponent(s.mapboxAccount.trim()))
    .replace("{style}", encodeURIComponent(s.mapboxStyle.trim()));
  return { key, url, tileSize: tpl.tileSize ?? 256, maxNativeZoom: tpl.maxNativeZoom, minNativeZoom: tpl.minNativeZoom ?? 0 };
}

/** What the map should show for these settings. */
export function resolveMap(s: MapSettings, imported: ImportedSet[] = []): ResolvedMap {
  if (s.mapProvider.startsWith("imported:")) {
    const set = imported.find((i) => `imported:${i.id}` === s.mapProvider);
    const base = set ? { key: set.key, url: "", tileSize: 256 as const, maxNativeZoom: set.maxZoom, minNativeZoom: set.minZoom } : null;
    return { provider: null, type: "custom", base, overlay: null, filterDark: s.mapDark, attribution: "", offline: true, problem: set ? null : "map.problems.missingSet" };
  }
  const p = providerById(s.mapProvider) ?? PROVIDERS[0];
  const types = providerTypes(p, s);
  const type = types.includes(s.mapType) ? s.mapType : types[0];
  const def = p.types[type]!;
  const token = p.token ? s.mapTokens[p.token]?.trim() ?? "" : "";
  let problem: string | null = null;
  if (p.token && !token) problem = "map.problems.token";
  if (p.id === "custom" && !/\{(z|zoom)\}/.test(s.customTileUrl)) problem = "map.problems.customUrl";
  const useDark = s.mapDark && !!def.dark;
  const base = fill(useDark ? def.dark! : def.base, s, token);
  const overlay = def.overlay ? fill(def.overlay, s, token) : null;
  const photo = type === "satellite" || type === "hybrid";
  return {
    provider: p,
    type,
    base,
    overlay,
    filterDark: s.mapDark && !useDark && !photo,
    attribution: p.id === "custom" ? s.customTileAttribution : p.attribution,
    offline: p.offline,
    problem,
  };
}

/** Every layer the tile store may be asked for: all providers with their
 *  tokens, so offline sets of other providers can still be completed. */
export function allLayers(s: MapSettings): { key: string; url: string | null }[] {
  const out = new Map<string, string | null>();
  for (const p of PROVIDERS) {
    const token = p.token ? s.mapTokens[p.token]?.trim() ?? "" : "";
    for (const t of providerTypes(p, s)) {
      const def = p.types[t]!;
      for (const tpl of [def.base, def.overlay, def.dark]) {
        if (!tpl) continue;
        const l = fill(tpl, s, token);
        const usable = (!p.token || token) && (p.id !== "custom" || /\{(z|zoom)\}/.test(l.url));
        out.set(l.key, usable ? l.url : null);
      }
    }
  }
  out.set(ELEVATION_LAYER.key, ELEVATION_LAYER.url);
  return [...out].map(([key, url]) => ({ key, url }));
}

// ------------------------------------------------------------ elevation

/** Terrain Tiles on AWS Open Data (Mapzen terrarium encoding): global, free,
 *  and allowed for offline use. About 30 m in most places at zoom 12. */
export const ELEVATION_LAYER = {
  key: "elev-terrarium",
  url: "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
  maxZoom: 12,
};
export const ELEVATION_ATTRIBUTION = "Terrain Tiles: Mapzen and AWS Open Data (SRTM, GMTED, ETOPO1 and others)";

/** Height in metres from a terrarium pixel. */
export const terrarium = (r: number, g: number, b: number) => r * 256 + g + b / 256 - 32768;

// ------------------------------------------------------------ tile math

export interface Bounds {
  north: number;
  south: number;
  east: number;
  west: number;
}

const MAX_LAT = 85.0511287798066;

export function lonToX(lon: number, z: number) {
  const n = 2 ** z;
  return Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
}

export function latToY(lat: number, z: number) {
  const n = 2 ** z;
  const r = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return Math.min(n - 1, Math.max(0, y));
}

export function tilesAt(b: Bounds, z: number) {
  const x = Math.abs(lonToX(b.east, z) - lonToX(b.west, z)) + 1;
  const y = Math.abs(latToY(b.south, z) - latToY(b.north, z)) + 1;
  return x * y;
}

/** A layer of an offline set, as the tile store wants it. */
export interface SetLayer {
  key: string;
  zoom_offset: number;
  max_zoom: number | null;
}

export function setLayer(l: ResolvedLayer): SetLayer {
  return { key: l.key, zoom_offset: l.tileSize === 512 ? -1 : 0, max_zoom: l.maxNativeZoom + (l.tileSize === 512 ? -1 : 0) };
}

export const ELEVATION_SET_LAYER: SetLayer = { key: ELEVATION_LAYER.key, zoom_offset: 0, max_zoom: ELEVATION_LAYER.maxZoom };

/** A zoom range with one end picked anew: the other end moves with it instead of ending up on the wrong side. */
export function zoomRange(now: { minZoom: number; maxZoom: number }, pick: { minZoom: number } | { maxZoom: number }): { minZoom: number; maxZoom: number } {
  if ("minZoom" in pick) return { minZoom: pick.minZoom, maxZoom: Math.max(now.maxZoom, pick.minZoom) };
  return { minZoom: Math.min(now.minZoom, pick.maxZoom), maxZoom: pick.maxZoom };
}

/** Tiles a set will hold: the same count the tile store plans. */
export function countTiles(b: Bounds, minZoom: number, maxZoom: number, layers: SetLayer[]): number {
  const seen = new Set<string>();
  let n = 0;
  for (const l of layers) {
    for (let z = minZoom; z <= maxZoom; z++) {
      // Past the layer's highest zoom that one, so an area that starts above it still gets the layer.
      const pz = Math.max(0, Math.min(l.max_zoom ?? 24, 24, z + l.zoom_offset));
      const k = `${l.key}/${pz}`;
      if (seen.has(k)) continue;
      seen.add(k);
      n += tilesAt(b, pz);
    }
  }
  return n;
}

/** Rough bytes per tile, for the size shown before a download. */
export function bytesPerTile(key: string): number {
  if (key === ELEVATION_LAYER.key) return 90_000;
  if (/imagery-labels|hybrid$/.test(key) && key.startsWith("vworld")) return 12_000;
  if (/labels/.test(key)) return 12_000;
  if (/satellite|imagery|hybrid/.test(key)) return 30_000;
  return 18_000;
}

export function estimateBytes(b: Bounds, minZoom: number, maxZoom: number, layers: SetLayer[]): number {
  return layers.reduce((sum, l) => sum + countTiles(b, minZoom, maxZoom, [l]) * bytesPerTile(l.key) * (l.zoom_offset < 0 ? 3 : 1), 0);
}

export const MAX_SET_TILES = 300_000;

export function fmtBytes(n: number): string {
  if (n < 1024) return isolate(`${n} B`);
  if (n < 1024 ** 2) return isolate(`${(n / 1024).toFixed(0)} KB`);
  if (n < 1024 ** 3) return isolate(`${(n / 1024 ** 2).toFixed(1)} MB`);
  return isolate(`${(n / 1024 ** 3).toFixed(2)} GB`);
}
