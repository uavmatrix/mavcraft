// What is being drawn on the 2D Plan map (lib/mapDraw.ts): takes the map's
// clicks while a tool is out, and shows the points so far with a line to the mouse.
import L from "leaflet";
import { DRAW_SNAP, drawClick, drawHover, drawing, drawPreview, useDraw } from "../lib/mapDraw";
import type { LatLon } from "../lib/survey";

const ll = (p: LatLon): L.LatLngExpression => [p.lat, p.lon];

export function drawLayer(map: L.Map): () => void {
  const group = L.layerGroup().addTo(map);
  const box = map.getContainer();
  let zoomBack = 0;

  const sync = () => {
    const d = useDraw.getState();
    group.clearLayers();
    // Pins and shapes under the mouse let the click through to the map.
    box.classList.toggle("mvx-drawing", !!d.job);
    window.clearTimeout(zoomBack);
    // A double-click ends a drawing: it must not zoom, and its second half comes after the end.
    if (d.job) map.doubleClickZoom.disable();
    else zoomBack = window.setTimeout(() => map.doubleClickZoom.enable(), 500);
    if (!d.job) return;
    const color = d.job.color;
    const { line, closed, circle } = drawPreview(d);
    const opts = { color, weight: 2.5, interactive: false } as const;
    if (closed) L.polygon(line.map(ll), { ...opts, fillOpacity: 0.14 }).addTo(group);
    else if (line.length > 1) L.polyline(line.map(ll), opts).addTo(group);
    if (circle) L.circle(ll(circle.c), { ...opts, radius: Math.max(1, circle.r), fillOpacity: 0.14 }).addTo(group);
    d.pts.forEach((p, i) => {
      // The first corner is what closes an area: it grows once it can.
      const ends = d.job!.shape === "area" && i === 0 && d.pts.length >= 3;
      L.circleMarker(ll(p), { radius: ends ? 8 : 5, color, weight: 2.5, fillColor: "#fff", fillOpacity: 1, interactive: false }).addTo(group);
    });
  };

  const onClick = (e: L.LeafletMouseEvent) => {
    const ev = e.originalEvent as MouseEvent & { mvxTool?: boolean };
    if (!drawing() || ev.mvxTool) return;
    ev.mvxTool = true;
    drawClick({ lat: e.latlng.lat, lon: e.latlng.lng }, (q) => map.latLngToContainerPoint(ll(q)).distanceTo(e.containerPoint) <= DRAW_SNAP);
  };
  const onMove = (e: L.LeafletMouseEvent) => void drawHover({ lat: e.latlng.lat, lon: e.latlng.lng });
  const onOut = () => void drawHover(null);
  map.on("click", onClick).on("mousemove", onMove).on("mouseout", onOut);

  let raf = 0;
  const unsub = useDraw.subscribe(() => {
    if (!raf) raf = requestAnimationFrame(() => ((raf = 0), sync()));
  });
  sync();
  return () => {
    unsub();
    cancelAnimationFrame(raf);
    window.clearTimeout(zoomBack);
    map.off("click", onClick).off("mousemove", onMove).off("mouseout", onOut);
    box.classList.remove("mvx-drawing");
    group.remove();
  };
}
