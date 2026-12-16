// Shades the map where the tile store holds no tiles of the map on screen, so
// it is clear what will be blank without a network. Shown while offline (or
// always, or never: Map drawer > Offline maps). Lookups are batched: one call
// per zoom for all the tiles Leaflet asks for in the same frame.
import L from "leaflet";
import { resolveMap, type ResolvedLayer } from "../lib/maps";
import { importedSets, tiles, useNet, useOffline } from "../lib/offline";
import { useApp } from "../lib/store";
import { storedTilesFor, type TileRange } from "../lib/uncached";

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

/** The layers whose tiles are checked: the base map and its labels overlay (imported files too: they may have gaps). */
function checkedLayers(): ResolvedLayer[] {
  const s = useApp.getState().settings;
  const m = resolveMap(s, importedSets(useOffline.getState().sets));
  if (!m.base || m.problem) return [];
  return [m.base, ...(m.overlay ? [m.overlay] : [])];
}

export function uncachedLayer(map: L.Map) {
  let layers: ResolvedLayer[] = [];
  let queue: Pending[] = [];
  let scheduled = false;

  const flush = () => {
    scheduled = false;
    const batch = queue;
    queue = [];
    const ls = layers;
    if (!ls.length) {
      for (const p of batch) p.done(undefined, p.canvas);
      return;
    }
    // Per layer and zoom, ask once for the x/y range of every tile in the batch.
    // A grid tile is hatched when any tile it draws, of any layer, is missing.
    const missing = new Set<Pending>();
    const ranges = new Map<Pending, TileRange[]>();
    const jobs: Promise<void>[] = [];
    for (const l of ls) {
      const groups = new Map<number, { p: Pending; r: TileRange }[]>();
      for (const p of batch) {
        const r = storedTilesFor(p.coords, l);
        if (!r) continue;
        (ranges.get(p) ?? ranges.set(p, []).get(p)!).push(r);
        const g = groups.get(r.z) ?? [];
        g.push({ p, r });
        groups.set(r.z, g);
      }
      for (const [z, g] of groups) {
        const x0 = Math.min(...g.map((e) => e.r.x0));
        const x1 = Math.max(...g.map((e) => e.r.x1));
        const y0 = Math.min(...g.map((e) => e.r.y0));
        const y1 = Math.max(...g.map((e) => e.r.y1));
        jobs.push(
          tiles
            .stored(l.key, z, x0, x1, y0, y1)
            .then((have) => {
              const set = new Set(have.map(([x, y]) => `${x}/${y}`));
              for (const { p, r } of g) {
                outer: for (let x = r.x0; x <= r.x1; x++)
                  for (let y = r.y0; y <= r.y1; y++)
                    if (!set.has(`${x}/${y}`)) {
                      missing.add(p);
                      break outer;
                    }
              }
            })
            .catch(() => {}),
        );
      }
    }
    void Promise.all(jobs).then(() => {
      for (const p of batch) {
        if (missing.has(p)) hatch(p.canvas);
        p.done(undefined, p.canvas);
      }
    });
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
    layers = want ? checkedLayers() : [];
    const key = layers.map((l) => `${l.key}|${l.tileSize}|${l.minNativeZoom}|${l.maxNativeZoom}`).join(",");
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
  // Tiles stored or removed (browsing, trimming, clearing the cache): redraw,
  // at most every 15 s so browsing online with "Always" doesn't flicker.
  let lastRev = useNet.getState().rev;
  let redrawAt = 0;
  let revTimer = 0;
  const onRev = () => {
    const rev = useNet.getState().rev;
    if (rev === lastRev) return;
    lastRev = rev;
    if (!shownKey || revTimer) return;
    const wait = Math.max(0, redrawAt + 15_000 - Date.now());
    revTimer = window.setTimeout(() => {
      revTimer = 0;
      redrawAt = Date.now();
      if (shownKey) grid.redraw();
    }, wait);
  };
  const unsubs = [useApp.subscribe(sync), useNet.subscribe(sync), useNet.subscribe(onRev), useOffline.subscribe(onSets)];
  sync();
  return {
    remove() {
      unsubs.forEach((u) => u());
      clearTimeout(revTimer);
      grid.remove();
    },
  };
}
