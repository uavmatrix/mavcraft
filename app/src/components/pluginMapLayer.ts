// Map layers from plugins on the 2D maps (Fly, Plan and the pop-out map, which
// all build their layers in FlyMap): GeoJSON from the plugin's own files, or
// tiles from a host the plugin listed in [net] domains. They sit over the
// base map and weather, under airspace and the mission, and never take clicks
// away from the map; a name shows as a tooltip on hover.
import L from "leaflet";
import { usePlugins } from "../lib/plugins";
import { layerShapes, layerTileUrl, runningLayers, usePluginLayers, type RunningLayer } from "../lib/pluginContent";

const PANE = "mvxPluginLayers";
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function pluginMapLayer(map: L.Map) {
  if (!map.getPane(PANE)) {
    const p = map.createPane(PANE);
    // Over the tiles (200) and weather radar (330), under the airspace (350) and mission (400).
    p.style.zIndex = "335";
  }
  /** Drawn layers by key, with what they were drawn from (plugin version, opacity). */
  const drawn = new Map<string, { sig: string; layer: L.Layer }>();
  let seq = 0;

  const make = async (r: RunningLayer): Promise<L.Layer | null> => {
    const { m, l } = r;
    if (l.tiles) {
      const url = layerTileUrl(m, l);
      if (!url) return null;
      return L.tileLayer(url, {
        pane: PANE,
        opacity: l.opacity,
        minZoom: l.min_zoom ?? undefined,
        // Shown as far in as the map goes; past the source's own zoom its tiles are scaled up.
        maxZoom: 22,
        maxNativeZoom: l.max_zoom ?? 19,
        attribution: l.attribution ? esc(l.attribution) : undefined,
      });
    }
    if (!l.file) return null;
    const shapes = await layerShapes(m, l).catch(() => []);
    const g = L.layerGroup([], { pane: PANE });
    for (const s of shapes) {
      const style = { pane: PANE, color: s.color, weight: s.width, opacity: l.opacity, fillColor: s.fill, fillOpacity: s.fillOpacity * l.opacity, bubblingMouseEvents: true };
      const shape =
        s.kind === "point"
          ? L.circleMarker(s.rings[0][0], { ...style, radius: 5, fillOpacity: 0.9 * l.opacity })
          : s.kind === "line"
            ? L.polyline(s.rings[0], style)
            : L.polygon(s.rings, style);
      if (s.name) shape.bindTooltip(esc(s.name), { sticky: true, direction: "top" });
      g.addLayer(shape);
    }
    return g;
  };

  const sync = async () => {
    const my = ++seq;
    const want = runningLayers().filter((r) => r.on);
    const keep = new Set<string>();
    for (const r of want) {
      const sig = `${r.m.version}|${r.l.opacity}|${r.l.tiles ?? r.l.file}`;
      keep.add(r.key);
      if (drawn.get(r.key)?.sig === sig) continue;
      const layer = await make(r);
      if (my !== seq) {
        layer?.remove();
        return;
      }
      drawn.get(r.key)?.layer.remove();
      drawn.delete(r.key);
      if (layer) {
        layer.addTo(map);
        drawn.set(r.key, { sig, layer });
      }
    }
    for (const [k, d] of drawn) {
      if (keep.has(k)) continue;
      d.layer.remove();
      drawn.delete(k);
    }
  };

  const unsub = [usePlugins.subscribe((s, p) => s.state !== p.state && void sync()), usePluginLayers.subscribe(() => void sync())];
  void sync();
  return () => {
    seq++;
    unsub.forEach((u) => u());
    for (const d of drawn.values()) d.layer.remove();
    drawn.clear();
  };
}
