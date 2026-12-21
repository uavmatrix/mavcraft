// Map layers from plugins in 3D, like the 2D maps' (pluginMapLayer.ts):
// GeoJSON draped on the ground (lines, areas and points with their names) and
// tiles from the plugin's own host as imagery over the base map. Live layers
// (map.layer) redraw when the plugin sends new shapes; a click on a live area
// with text shows its card, as the 2D map's popup does.
import { Credit, ImageryLayer, UrlTemplateImageryProvider } from "@cesium/engine";
import { usePlugins } from "../../lib/plugins";
import { layerShapes, layerTileUrl, runningLayers, usePluginLayers, type Shape } from "../../lib/pluginContent";
import { liveVersion, shapeAt, usePluginLive } from "../../lib/pluginLive";
import { shapeCard } from "../pluginMapLayer";
import { Draw3D, type Item } from "./extras3d";
import type { Scene3D } from "./scene";

/** Cesium reads hex and rgb(a) colours; others (oklch) get the default. */
const cesiumColor = (c: string, def = "#f97316") => (/^#|^rgba?\(/.test(c) ? c : def);
const dot = (c: string) =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><circle cx="6" cy="6" r="4.5" fill="${c}" stroke="rgba(0,0,0,.6)" stroke-width="1.2"/></svg>`)}`;

export function pluginLayers3d(scene: Scene3D) {
  const draw = new Draw3D(scene);
  let seq = 0;
  let tiles = new Map<string, { sig: string; layer: ImageryLayer }>();
  /** Shapes of the live layers shown, in drawing order, for their cards. */
  let live: { key: string; shapes: Shape[] }[] = [];
  let card: HTMLDivElement | null = null;
  /** The layer and its version the open card came from: it closes when they change or go. */
  let cardFrom: { key: string; v: number } | null = null;
  const closeCard = () => {
    card?.remove();
    card = null;
    cardFrom = null;
  };
  /** The card above where it was clicked (canvas pixels), like the 2D map's popup. */
  const showCard = (s: Shape, at: { x: number; y: number } | null) => {
    closeCard();
    const el = document.createElement("div");
    el.className = "mvx-shape-card3d";
    if (at) {
      el.style.left = `${Math.round(at.x)}px`;
      el.style.top = `${Math.round(at.y)}px`;
    }
    el.dataset.testid = "shape-card-3d";
    // shapeCard escapes the plugin's text.
    el.innerHTML = shapeCard(s);
    const x = document.createElement("button");
    x.textContent = "×";
    x.setAttribute("aria-label", "close");
    x.addEventListener("click", closeCard);
    el.appendChild(x);
    scene.widget.container.appendChild(el);
    card = el;
  };
  // Found by where the click lands on the ground, as on the 2D map.
  const offClick = scene.onGroundClick((lat, lon, at) => {
    const px = (ll: [number, number]) => scene.screenOf(ll[0], ll[1]) ?? { x: -1e6, y: -1e6 };
    for (const l of [...live].reverse()) {
      const s = shapeAt(l.shapes, [lat, lon], px);
      if (s) {
        showCard(s, at);
        cardFrom = { key: l.key, v: liveVersion(l.key) };
        return true;
      }
    }
    closeCard();
    return false;
  });

  const sync = async () => {
    const my = ++seq;
    const want = runningLayers().filter((r) => r.on);
    const items: Item[] = [];
    const nextLive: { key: string; shapes: Shape[] }[] = [];
    const nextTiles = new Map<string, { sig: string; layer: ImageryLayer }>();
    for (const r of want) {
      const { m, l } = r;
      if (l.tiles) {
        const url = layerTileUrl(m, l);
        if (!url) continue;
        const sig = `${m.version}|${l.tiles}|${l.opacity}`;
        const had = tiles.get(r.key);
        const layer =
          had?.sig === sig
            ? had.layer
            : new ImageryLayer(
                new UrlTemplateImageryProvider({
                  url,
                  // Always from level 0: a higher minimum makes Cesium ask for every tile of the globe at that level.
                  maximumLevel: l.max_zoom ?? 19,
                  credit: l.attribution ? new Credit(l.attribution, false) : undefined,
                }),
                { alpha: l.opacity },
              );
        // A missing tile is normal for an overlay: keep Cesium quiet about it.
        if (layer !== had?.layer) layer.imageryProvider.errorEvent.addEventListener(() => {});
        nextTiles.set(r.key, { sig, layer });
        continue;
      }
      if (!l.file && !l.live) continue;
      const shapes = await layerShapes(m, l).catch(() => []);
      if (my !== seq) return;
      if (l.live) nextLive.push({ key: r.key, shapes });
      shapes.forEach((s, i) => {
        const k = `pl-${r.key}-${i}`;
        const color = cesiumColor(s.color);
        if (s.kind === "point") items.push({ k, icon: dot(color), at: s.rings[0][0], size: 12, label: s.name || undefined });
        else if (s.kind === "line") items.push({ k, line: s.rings[0], color, width: s.width, alpha: l.opacity, dash: s.dashed ? 12 : undefined });
        else {
          items.push({ k: `${k}-f`, poly: s.rings[0], holes: s.rings.slice(1).filter((h) => h.length >= 3), color: cesiumColor(s.fill, color), alpha: Math.min(0.9, s.fillOpacity * l.opacity) });
          items.push({ k, line: [...s.rings[0], s.rings[0][0]], color, width: s.width, alpha: l.opacity, dash: s.dashed ? 12 : undefined });
        }
      });
    }
    if (my !== seq) return;
    tiles = nextTiles;
    live = nextLive;
    // The card's layer was cleared, changed or hidden: what it said may be out of date.
    if (cardFrom && !nextLive.some((l) => l.key === cardFrom!.key && liveVersion(l.key) === cardFrom!.v)) closeCard();
    scene.setOverlayImagery([...nextTiles.values()].map((t) => t.layer), "plugins");
    if (draw.set(items)) scene.widget.scene.requestRender();
  };

  const unsub = [usePlugins.subscribe((s, p) => s.state !== p.state && void sync()), usePluginLayers.subscribe(() => void sync()), usePluginLive.subscribe((s, p) => s.layers !== p.layers && void sync())];
  void sync();
  return {
    remove: () => {
      seq++;
      unsub.forEach((u) => u());
      offClick();
      closeCard();
      scene.setOverlayImagery([], "plugins");
      draw.remove();
    },
  };
}
