// Map layers from plugins on the 2D maps (Fly, Plan and the pop-out map, which
// all build their layers in FlyMap): GeoJSON from the plugin's own files, or
// tiles from a host the plugin listed in [net] domains. They sit over the
// base map and weather, under airspace and the mission, and never take clicks
// away from the map; a name shows as a tooltip on hover. Live layers (the
// plugin's code sends the shapes, map.layer) redraw when it sends new ones,
// and a click on a shape with text opens its card.
import L from "leaflet";
import { usePlugins } from "../lib/plugins";
import { layerShapes, layerTileUrl, runningLayers, usePluginLayers, type RunningLayer, type Shape } from "../lib/pluginContent";
import { liveVersion, shapeAt, usePluginLive } from "../lib/pluginLive";

const PANE = "mvxPluginLayers";
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A shape's card: its name and text, escaped (plugins send plain text). */
export function shapeCard(s: Pick<Shape, "name" | "body" | "color">): string {
  const body = s.body ? `<div class="mvx-shape-body">${esc(s.body).replace(/\n/g, "<br>")}</div>` : "";
  const title = s.name ? `<b style="border-left:3px solid ${esc(s.color)};padding-left:6px">${esc(s.name)}</b>` : "";
  return `<div class="mvx-shape-card">${title}${body}</div>`;
}

/** `cards`: clicks open live shapes' cards (the Fly maps; in Plan a click adds a waypoint). */
export function pluginMapLayer(map: L.Map, cards = true) {
  if (!map.getPane(PANE)) {
    const p = map.createPane(PANE);
    // Over the tiles (200) and weather radar (330), under the airspace (350) and mission (400).
    p.style.zIndex = "335";
  }
  /** Drawn layers by key, with what they were drawn from (plugin version, opacity). */
  const drawn = new Map<string, { sig: string; layer: L.Layer }>();
  /** Shapes of the live layers shown, for their cards. */
  const live = new Map<string, Shape[]>();
  let seq = 0;
  /** The open card and the layer version it came from: it closes when that changes or goes. */
  let card: { popup: L.Popup; key: string; v: number } | null = null;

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
    if (!l.file && !l.live) return null;
    const shapes = await layerShapes(m, l).catch(() => []);
    if (l.live) live.set(r.key, shapes);
    const g = L.layerGroup([], { pane: PANE });
    for (const s of shapes) {
      const style = { pane: PANE, color: s.color, weight: s.width, opacity: l.opacity, fillColor: s.fill, fillOpacity: s.fillOpacity * l.opacity, bubblingMouseEvents: true, dashArray: s.dashed ? "6 5" : undefined };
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
      const sig = `${r.m.version}|${r.l.opacity}|${r.l.tiles ?? r.l.file ?? `live:${liveVersion(r.key)}`}`;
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
    for (const k of live.keys()) if (!keep.has(k)) live.delete(k);
    // The card's layer was cleared, changed or hidden: what it said may be out of date.
    if (card && (!live.has(card.key) || liveVersion(card.key) !== card.v)) {
      map.closePopup(card.popup);
      card = null;
    }
  };

  // A click on a live shape with more to say opens its card (plain text,
  // escaped). Found by position rather than by the shape's own click: the
  // map draws on canvases, and the ones above this pane take the events.
  const onClick = (e: L.LeafletMouseEvent) => {
    // Fixing a measure or picking a camera point (mapToolsLayer): that click is used, as on the 3D map.
    if ((e.originalEvent as MouseEvent & { mvxTool?: boolean }).mvxTool) return;
    const at: [number, number] = [e.latlng.lat, e.latlng.lng];
    const px = (ll: [number, number]) => map.latLngToContainerPoint(ll);
    for (const [key, shapes] of [...live.entries()].reverse()) {
      const s = shapeAt(shapes, at, px);
      if (!s) continue;
      const popup = L.popup({ maxWidth: 320, className: "mvx-shape-popup" }).setLatLng(e.latlng).setContent(shapeCard(s)).openOn(map);
      card = { popup, key, v: liveVersion(key) };
      popup.on("remove", () => {
        if (card?.popup === popup) card = null;
      });
      return;
    }
  };
  if (cards) map.on("click", onClick);

  const unsub = [usePlugins.subscribe((s, p) => s.state !== p.state && void sync()), usePluginLayers.subscribe(() => void sync()), usePluginLive.subscribe((s, p) => s.layers !== p.layers && void sync())];
  void sync();
  return () => {
    seq++;
    map.off("click", onClick);
    if (card) map.closePopup(card.popup);
    unsub.forEach((u) => u());
    for (const d of drawn.values()) d.layer.remove();
    drawn.clear();
  };
}
