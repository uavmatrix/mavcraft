// Shades the map where the tile store holds no tiles of the map on screen, so
// it is clear what will be blank without a network. Shown while offline (or
// always, or never: Map drawer > Offline maps). Lookups are batched: one call
// per zoom for all the tiles Leaflet asks for in the same frame.
import L from "leaflet";
import { resolveMap, type ResolvedLayer } from "../lib/maps";
import { importedSets, tiles, useNet, useOffline } from "../lib/offline";
import { useApp } from "../lib/store";
import { storedTileFor } from "../lib/uncached";

interface Pending {
  coords: L.Coords;
  canvas: HTMLCanvasElement;
  done: L.DoneCallback;
}

function hatch(c: HTMLCanvasElement) {
  const g = c.getContext("2d");
  if (!g) return;
  const s = c.width;
  g.fillStyle = "rgba(10,10,10,0.38)";
  g.fillRect(0, 0, s, s);
  g.strokeStyle = "rgba(249,115,22,0.35)";
  g.lineWidth = 1.5;
  g.beginPath();
  for (let d = -s; d < s; d += 14) {
    g.moveTo(d, s);
    g.lineTo(d + s, 0);
  }
  g.stroke();
}

/** The layer whose tiles are checked: the base map, or none when nothing is fetched (imported sets are all local). */
function checkedLayer(): ResolvedLayer | null {
  const s = useApp.getState().settings;
  if (s.mapProvider.startsWith("imported:")) return null;
  const m = resolveMap(s, importedSets(useOffline.getState().sets));
  return m.base && !m.problem ? m.base : null;
}

export function uncachedLayer(map: L.Map) {
  let base: ResolvedLayer | null = null;
  let queue: Pending[] = [];
  let scheduled = false;

  const flush = () => {
    scheduled = false;
    const batch = queue;
    queue = [];
    const l = base;
    if (!l) {
      for (const p of batch) p.done(undefined, p.canvas);
      return;
    }
    // Group by the layer's own zoom, then ask once for the whole x/y range.
    const groups = new Map<number, { p: Pending; x: number; y: number }[]>();
    for (const p of batch) {
      const t = storedTileFor(p.coords, l);
      if (!t) {
        p.done(undefined, p.canvas);
        continue;
      }
      const g = groups.get(t.z) ?? [];
      g.push({ p, x: t.x, y: t.y });
      groups.set(t.z, g);
    }
    for (const [z, g] of groups) {
      const xs = g.map((e) => e.x);
      const ys = g.map((e) => e.y);
      void tiles
        .stored(l.key, z, Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys))
        .then((have) => new Set(have.map(([x, y]) => `${x}/${y}`)))
        .catch(() => null)
        .then((have) => {
          for (const e of g) {
            if (have && !have.has(`${e.x}/${e.y}`)) hatch(e.p.canvas);
            e.p.done(undefined, e.p.canvas);
          }
        });
    }
  };

  const Grid = L.GridLayer.extend({
    createTile(coords: L.Coords, done: L.DoneCallback) {
      const c = document.createElement("canvas");
      const size = (this as L.GridLayer).getTileSize();
      c.width = size.x;
      c.height = size.y;
      queue.push({ coords, canvas: c, done });
      if (!scheduled) {
        scheduled = true;
        requestAnimationFrame(flush);
      }
      return c;
    },
  });
  const grid: L.GridLayer = new (Grid as unknown as new (o: L.GridLayerOptions) => L.GridLayer)({ zIndex: 3, pane: "tilePane", maxZoom: 22, updateWhenZooming: false, keepBuffer: 2 });

  let shownKey = "";
  let lastSettings: unknown = null;
  let lastOnline: boolean | null = null;
  const sync = () => {
    // The app store changes with every telemetry update: only settings and the network matter here.
    const settings = useApp.getState().settings;
    const online = useNet.getState().online;
    if (settings === lastSettings && online === lastOnline) return;
    lastSettings = settings;
    lastOnline = online;
    const mode = settings.mapShadeUncached;
    const want = mode === "always" || (mode === "offline" && !online);
    base = want ? checkedLayer() : null;
    const key = base ? `${base.key}|${base.tileSize}|${base.maxNativeZoom}` : "";
    if (key === shownKey) return;
    shownKey = key;
    if (!key) grid.remove();
    else {
      if (!map.hasLayer(grid)) grid.addTo(map);
      grid.redraw();
    }
  };
  // Sets change as downloads finish: redraw so new tiles lose their shading.
  let setsKey = "";
  const onSets = () => {
    const k = useOffline
      .getState()
      .sets.map((s) => `${s.id}:${s.tiles}`)
      .join(",");
    if (k === setsKey) return;
    setsKey = k;
    // A new set can also change which layer is checked (an imported map).
    lastSettings = null;
    sync();
    if (shownKey) grid.redraw();
  };
  const unsubs = [useApp.subscribe(sync), useNet.subscribe(sync), useOffline.subscribe(onSets)];
  sync();
  return {
    remove() {
      unsubs.forEach((u) => u());
      grid.remove();
    },
  };
}
