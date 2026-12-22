// What is being drawn on the 2D Plan map (lib/mapDraw.ts): takes the map's
// clicks while a tool is out, and shows the points so far with a line to the mouse.
// The shapes stay and are only moved as the mouse moves, in a layer of their own:
// on the map's shared canvas every move would draw the whole plan again under them.
import L from "leaflet";
import { DRAW_SNAP, drawClick, drawHover, drawing, drawPreview, useDraw, type DrawJob } from "../lib/mapDraw";
import type { LatLon } from "../lib/survey";

const PANE = "mvx-draw";
const ll = (p: LatLon): L.LatLngTuple => [p.lat, p.lon];

export function drawLayer(map: L.Map): () => void {
  const pane = map.createPane(PANE);
  // Over the route, under the pins.
  pane.style.cssText = "z-index:450;pointer-events:none";
  const renderer = L.svg({ pane: PANE });
  const group = L.layerGroup().addTo(map);
  const box = map.getContainer();
  let zoomBack = 0;
  /** The shapes on the map, and what they were made for. */
  let made: { job: DrawJob; pts: LatLon[]; closed: boolean; follow: L.Polyline | L.Circle | null } | null = null;

  const sync = () => {
    const d = useDraw.getState();
    if (d.job !== made?.job) {
      // Pins and shapes under the mouse let the click through to the map.
      box.classList.toggle("mvx-drawing", !!d.job);
      window.clearTimeout(zoomBack);
      // A double-click ends a drawing: it must not zoom, and its second half comes after the end.
      if (d.job) map.doubleClickZoom.disable();
      else zoomBack = window.setTimeout(() => map.doubleClickZoom.enable(), 500);
    }
    if (!d.job) {
      group.clearLayers();
      made = null;
      return;
    }
    const color = d.job.color;
    const { line, closed, circle } = drawPreview(d);
    // The same drawing with the mouse somewhere else.
    if (made && made.job === d.job && made.pts === d.pts && made.closed === closed && made.follow && (circle || line.length > 1)) {
      if (circle) (made.follow as L.Circle).setRadius(Math.max(1, circle.r));
      else (made.follow as L.Polyline).setLatLngs(line.map(ll));
      return;
    }
    group.clearLayers();
    const opts = { color, weight: 2.5, interactive: false, renderer, pane: PANE } as const;
    let follow: L.Polyline | L.Circle | null = null;
    if (circle) follow = L.circle(ll(circle.c), { ...opts, radius: Math.max(1, circle.r), fillOpacity: 0.14 });
    else if (closed) follow = L.polygon(line.map(ll), { ...opts, fillOpacity: 0.14 }) as unknown as L.Polyline;
    else if (line.length > 1) follow = L.polyline(line.map(ll), opts);
    follow?.addTo(group);
    made = { job: d.job, pts: d.pts, closed, follow };
    d.pts.forEach((p, i) => {
      // The first corner is what closes an area: it grows once it can.
      const ends = d.job!.shape === "area" && i === 0 && d.pts.length >= 3;
      L.circleMarker(ll(p), { ...opts, radius: ends ? 8 : 5, fillColor: "#fff", fillOpacity: 1 }).addTo(group);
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
