// Imported map overlays (KML/KMZ/shapefile), the dashed preview of shapes
// being imported, and the terrain profile's cursor. Drawn imperatively and
// redrawn only when those stores change.
import L from "leaflet";
import type { GeoFeature } from "../lib/core";
import { useOverlays, usePendingImport } from "../lib/planImport";
import { useProfileCursor } from "../lib/terrainProfile";

const COLOR = "#22d3ee";

function draw(group: L.LayerGroup, features: GeoFeature[], preview: boolean) {
  const style = { color: preview ? "#f97316" : COLOR, weight: preview ? 2 : 1.6, opacity: 0.9, dashArray: preview ? "5 4" : undefined, interactive: !preview };
  for (const f of features) {
    const ll = f.points.map((p) => [p.lat, p.lon] as [number, number]);
    let layer: L.Layer;
    if (f.shape === "point") layer = L.circleMarker(ll[0], { ...style, radius: 4, fillOpacity: 0.8, fillColor: style.color });
    else if (f.shape === "line") layer = L.polyline(ll, style);
    else layer = L.polygon([ll, ...(f.holes ?? []).map((h) => h.map((p) => [p.lat, p.lon] as [number, number]))], { ...style, fillOpacity: preview ? 0.08 : 0.06 });
    if (!preview && f.name) (layer as L.Path).bindTooltip(f.name, { sticky: true });
    group.addLayer(layer);
  }
}

export function overlayLayer(map: L.Map, withPreview: boolean) {
  const group = L.layerGroup().addTo(map);
  const preview = L.layerGroup().addTo(map);
  const cursor = L.circleMarker([0, 0], { radius: 5, color: "#fff", weight: 2, fillColor: "#e040fb", fillOpacity: 1, interactive: false });

  const redraw = () => {
    group.clearLayers();
    for (const o of useOverlays.getState().overlays) if (o.visible) draw(group, o.features, false);
  };
  const redrawPreview = () => {
    preview.clearLayers();
    const p = usePendingImport.getState().pending;
    if (!p || !withPreview) return;
    draw(preview, p.features, true);
    const b = L.latLngBounds(p.features.flatMap((f) => f.points.map((q) => [q.lat, q.lon] as [number, number])));
    if (b.isValid()) map.fitBounds(b, { padding: [40, 40], maxZoom: 18 });
  };
  const moveCursor = () => {
    const at = useProfileCursor.getState().at;
    if (!at) cursor.remove();
    else {
      cursor.setLatLng([at.lat, at.lon]);
      if (!map.hasLayer(cursor)) cursor.addTo(map);
    }
  };
  redraw();
  redrawPreview();
  const unsub = [
    useOverlays.subscribe((s, p) => s.overlays !== p.overlays && redraw()),
    usePendingImport.subscribe((s, p) => s.pending !== p.pending && redrawPreview()),
    withPreview ? useProfileCursor.subscribe(moveCursor) : () => {},
  ];
  return {
    /** Stop listening. The layers go with the map: removing canvas paths just before map.remove() leaves Leaflet a redraw on a dead canvas. */
    remove() {
      unsub.forEach((u) => u());
    },
  };
}
