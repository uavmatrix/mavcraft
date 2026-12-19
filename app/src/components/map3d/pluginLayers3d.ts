// Map layers from plugins in 3D, like the 2D maps' (pluginMapLayer.ts):
// GeoJSON draped on the ground (lines, areas and points with their names) and
// tiles from the plugin's own host as imagery over the base map.
import { Credit, ImageryLayer, UrlTemplateImageryProvider } from "@cesium/engine";
import { usePlugins } from "../../lib/plugins";
import { layerShapes, layerTileUrl, runningLayers, usePluginLayers } from "../../lib/pluginContent";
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

  const sync = async () => {
    const my = ++seq;
    const want = runningLayers().filter((r) => r.on);
    const items: Item[] = [];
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
      if (!l.file) continue;
      const shapes = await layerShapes(m, l).catch(() => []);
      if (my !== seq) return;
      shapes.forEach((s, i) => {
        const k = `pl-${r.key}-${i}`;
        const color = cesiumColor(s.color);
        if (s.kind === "point") items.push({ k, icon: dot(color), at: s.rings[0][0], size: 12, label: s.name || undefined });
        else if (s.kind === "line") items.push({ k, line: s.rings[0], color, width: s.width, alpha: l.opacity });
        else {
          items.push({ k: `${k}-f`, poly: s.rings[0], holes: s.rings.slice(1).filter((h) => h.length >= 3), color: cesiumColor(s.fill, color), alpha: Math.min(0.9, s.fillOpacity * l.opacity) });
          items.push({ k, line: [...s.rings[0], s.rings[0][0]], color, width: s.width, alpha: l.opacity });
        }
      });
    }
    if (my !== seq) return;
    tiles = nextTiles;
    scene.setOverlayImagery([...nextTiles.values()].map((t) => t.layer), "plugins");
    if (draw.set(items)) scene.widget.scene.requestRender();
  };

  const unsub = [usePlugins.subscribe((s, p) => s.state !== p.state && void sync()), usePluginLayers.subscribe(() => void sync())];
  void sync();
  return {
    remove: () => {
      seq++;
      unsub.forEach((u) => u());
      scene.setOverlayImagery([], "plugins");
      draw.remove();
    },
  };
}
