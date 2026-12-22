// The survey on the Plan map: its areas (polygons, corridor line or structure
// circle) and no-fly zones with handles to shape them, and a live preview of
// the flight path (each flight of a split survey, the picked one bright, with
// numbered start points). Driven by store subscriptions, outside React.
// Handles are kept while the polygons' point counts stay the same, so a drag
// is never interrupted by a redraw.
import L from "leaflet";
import i18n from "../i18n";
import { useApp } from "../lib/store";
import type { LatLon, SurveyShape } from "../lib/survey";
import { currentLines, minPoints, ringPts, ringsOf, useSurvey, useSurveyPrefs, withRing, type RingRef } from "../lib/surveyState";

const AREA = "#f97316";
const HOLE = "#ef4444";
const PATH = "#22d3ee";
const OTHER = "#64748b";

const handleIcon = (kind: "vertex" | "mid" | "center" | "radius", hole = false) =>
  L.divIcon({
    className: "",
    html: `<div class="mvx-survey-h mvx-survey-${kind}${hole ? " mvx-survey-hole" : ""}"></div>`,
    iconSize: kind === "mid" ? [10, 10] : [14, 14],
    iconAnchor: kind === "mid" ? [5, 5] : [7, 7],
  });

const startIcon = (n: number, current: boolean) =>
  L.divIcon({
    className: "",
    html: `<div class="mvx-survey-flight${current ? " is-current" : ""}">${n}</div>`,
    iconSize: [18, 18],
    // Up and to the right of the point, so a corner handle there doesn't hide the number.
    iconAnchor: [-3, 21],
  });

const ll = (p: LatLon): L.LatLngExpression => [p.lat, p.lon];
const pt = (l: L.LatLng): LatLon => ({ lat: l.lat, lon: l.lng });

/** Attach the survey layer to the Plan map. Returns a cleanup function. */
export function surveyLayer(map: L.Map): () => void {
  const group = L.layerGroup().addTo(map);
  const shapes = L.layerGroup().addTo(group);
  const structure = L.circle([0, 0], { radius: 1, color: AREA, weight: 2, fillOpacity: 0.15, interactive: false });
  const paths = L.layerGroup().addTo(group);
  const approach = L.polyline([], { color: PATH, weight: 1.2, opacity: 0.6, dashArray: "3 5", interactive: false }).addTo(group);
  const starts = L.layerGroup().addTo(group);
  const handles = L.layerGroup().addTo(group);
  /** Handles per ring, to move them without rebuilding. */
  let ringHandles: { ref: RingRef; vertices: L.Marker[]; mids: L.Marker[]; closed: boolean }[] = [];
  let center: L.Marker | null = null;
  let radius: L.Marker | null = null;
  let builtFor = "";
  /** The handle being dragged (it moves itself), and whether it is a midpoint turning into a new point. */
  let dragging: L.Marker | null = null;
  let midDrag = false;

  // New shapes start in the middle of the view, sized to it.
  useSurvey.getState().set({
    view: () => {
      const b = map.getBounds();
      const c = map.getCenter();
      const size = Math.min(map.distance(b.getNorthWest(), b.getNorthEast()), map.distance(b.getNorthWest(), b.getSouthWest()));
      return { center: { lat: c.lat, lon: c.lng }, size };
    },
  });

  const setShape = (sh: SurveyShape) => useSurvey.getState().set({ shape: sh });
  const midOf = (a: LatLon, b: LatLon): LatLon => ({ lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 });

  /** Rebuild the handles (only when the number of points or the kind changes). */
  // Over the waypoint pins wherever they are: Leaflet adds how far down the map a marker is.
  const build = (sh: SurveyShape) => {
    handles.clearLayers();
    ringHandles = [];
    center = null;
    radius = null;
    if (sh.kind === "structure") {
      center = L.marker(ll(sh.center), { icon: handleIcon("center"), draggable: true, zIndexOffset: 5000, keyboard: false });
      center.bindTooltip(i18n.t("survey.map.center"), { direction: "top", offset: [0, -8] });
      center.on("drag", () => {
        const cur = useSurvey.getState().shape;
        if (cur) setShape({ ...cur, center: pt(center!.getLatLng()) });
      });
      radius = L.marker(ll(radiusPoint(sh)), { icon: handleIcon("radius"), draggable: true, zIndexOffset: 5000, keyboard: false });
      radius.bindTooltip(i18n.t("survey.map.radius"), { direction: "top", offset: [0, -8] });
      radius.on("drag", () => {
        const cur = useSurvey.getState().shape;
        if (cur) setShape({ ...cur, radius: Math.max(1, Math.round(map.distance(ll(cur.center), radius!.getLatLng()))) });
      });
      handles.addLayer(center).addLayer(radius);
      return;
    }
    for (const ring of ringsOf(sh)) {
      const ref = ring.ref;
      const closed = !(ref === 0 && sh.kind === "corridor");
      const rh = { ref, vertices: [] as L.Marker[], mids: [] as L.Marker[], closed };
      ring.pts.forEach((p, i) => {
        const m = L.marker(ll(p), { icon: handleIcon("vertex", ring.hole), draggable: true, zIndexOffset: 5000, keyboard: false });
        m.bindTooltip(i18n.t(ring.hole ? "survey.map.holeVertex" : "survey.map.vertex"), { direction: "top", offset: [0, -8] });
        m.on("dragstart", () => (dragging = m));
        m.on("dragend", () => (dragging = null));
        m.on("drag", () => {
          const cur = useSurvey.getState().shape;
          if (!cur) return;
          const pts = ringPts(cur, ref).slice();
          pts[i] = pt(m.getLatLng());
          setShape(withRing(cur, ref, pts));
        });
        // Right-click (or long-press) removes a point while enough remain.
        m.on("contextmenu", (e) => {
          L.DomEvent.stop(e);
          const cur = useSurvey.getState().shape;
          if (!cur) return;
          const pts = ringPts(cur, ref);
          if (pts.length <= minPoints(cur, ref)) return;
          setShape(withRing(cur, ref, pts.filter((_, j) => j !== i)));
        });
        m.on("click", (e) => L.DomEvent.stop(e));
        rh.vertices.push(m);
        handles.addLayer(m);
      });
      const n = closed ? ring.pts.length : ring.pts.length - 1;
      for (let i = 0; i < n; i++) {
        const a = ring.pts[i];
        const b = ring.pts[(i + 1) % ring.pts.length];
        const m = L.marker(ll(midOf(a, b)), { icon: handleIcon("mid", ring.hole), draggable: true, zIndexOffset: 4000, keyboard: false, opacity: 0.85 });
        m.bindTooltip(i18n.t("survey.map.add"), { direction: "top", offset: [0, -6] });
        // Dragging a midpoint inserts a new point there.
        let inserted = false;
        m.on("dragstart", () => {
          inserted = false;
          midDrag = true;
        });
        m.on("drag", () => {
          const cur = useSurvey.getState().shape;
          if (!cur) return;
          const pts = ringPts(cur, ref).slice();
          if (!inserted) {
            pts.splice(i + 1, 0, pt(m.getLatLng()));
            inserted = true;
            // Don't rebuild mid-drag: this handle now stands for the new point.
            builtFor = key(withRing(cur, ref, pts));
          } else pts[i + 1] = pt(m.getLatLng());
          setShape(withRing(cur, ref, pts));
        });
        m.on("dragend", () => {
          midDrag = false;
          builtFor = "";
          sync();
        });
        m.on("click", (e) => {
          L.DomEvent.stop(e);
          const cur = useSurvey.getState().shape;
          if (!cur) return;
          const pts = ringPts(cur, ref).slice();
          pts.splice(i + 1, 0, midOf(pts[i], pts[(i + 1) % pts.length]));
          setShape(withRing(cur, ref, pts));
        });
        rh.mids.push(m);
        handles.addLayer(m);
      }
      ringHandles.push(rh);
    }
  };

  const key = (sh: SurveyShape) => (sh.kind === "structure" ? "structure" : `${sh.kind}:${ringsOf(sh).map((r) => `${r.ref}.${r.pts.length}`).join(",")}`);

  const sync = () => {
    const sh = useSurvey.getState().shape;
    shapes.clearLayers();
    paths.clearLayers();
    starts.clearLayers();
    if (!sh) {
      approach.setLatLngs([]);
      structure.remove();
      handles.clearLayers();
      builtFor = "";
      return;
    }
    if (key(sh) !== builtFor) {
      builtFor = key(sh);
      build(sh);
    } else if (!midDrag) {
      // Same handles: move them.
      if (sh.kind === "structure") {
        center?.setLatLng(ll(sh.center));
        radius?.setLatLng(ll(radiusPoint(sh)));
      } else {
        for (const rh of ringHandles) {
          const pts = ringPts(sh, rh.ref);
          pts.forEach((p, i) => {
            const m = rh.vertices[i];
            if (m && m !== dragging) m.setLatLng(ll(p));
          });
          rh.mids.forEach((m, i) => {
            const a = pts[i];
            const b = pts[(i + 1) % pts.length];
            if (a && b) m.setLatLng(ll(midOf(a, b)));
          });
        }
      }
    }
    if (sh.kind === "structure") {
      structure.setLatLng(ll(sh.center)).setRadius(Math.max(1, sh.radius));
      if (!group.hasLayer(structure)) group.addLayer(structure);
    } else {
      structure.remove();
      for (const r of ringsOf(sh)) {
        if (r.hole) L.polygon(r.pts.map(ll), { color: HOLE, weight: 2, dashArray: "5 4", fillColor: HOLE, fillOpacity: 0.18, interactive: false }).addTo(shapes);
        else if (sh.kind === "corridor") L.polyline(r.pts.map(ll), { color: AREA, weight: 2, dashArray: "6 4", interactive: false }).addTo(shapes);
        else L.polygon(r.pts.map(ll), { color: AREA, weight: 2, fillOpacity: 0.08, interactive: false }).addTo(shapes);
      }
    }
    // The flight preview, from where the vehicle is before the survey.
    const cur = currentLines();
    if (!cur) return;
    const { lines } = cur;
    // Other flights first, so the picked one draws on top.
    for (const p of [...lines.paths].sort((a, b) => Number(a.current) - Number(b.current))) {
      L.polyline(p.pts.map(ll), p.current ? { color: PATH, weight: 1.6, opacity: 0.95, interactive: false } : { color: OTHER, weight: 1.3, opacity: 0.8, interactive: false }).addTo(paths);
    }
    approach.setLatLngs(lines.approach.map(ll));
    // The way home round no-fly zones, dashed like the way in.
    if (lines.back.length > 1) L.polyline(lines.back.map(ll), { color: PATH, weight: 1.2, opacity: 0.6, dashArray: "3 5", interactive: false }).addTo(paths);
    for (const s of lines.starts) {
      const m = L.marker(ll(s.at), { icon: startIcon(s.n, s.current), keyboard: false, zIndexOffset: s.current ? 700 : 600 });
      m.bindTooltip(i18n.t("survey.map.flightStart", { n: s.n }), { direction: "top", offset: [0, -8] });
      m.on("click", (e) => {
        L.DomEvent.stop(e);
        useSurvey.getState().set({ sortie: s.n - 1 });
      });
      m.addTo(starts);
    }
  };

  // Coalesce bursts (a drag fires many events) into one redraw per frame.
  let raf = 0;
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(() => ((raf = 0), sync()));
  };
  const unsubs = [
    useSurvey.subscribe((s, p) => {
      if (s.shape !== p.shape || s.block !== p.block || s.sortie !== p.sortie) schedule();
    }),
    useSurveyPrefs.subscribe(schedule),
    useApp.subscribe((s, p) => {
      if (s.mission !== p.mission && useSurvey.getState().shape) schedule();
    }),
  ];
  sync();

  return () => {
    cancelAnimationFrame(raf);
    unsubs.forEach((u) => u());
    useSurvey.getState().set({ view: null });
    group.remove();
  };
}

/** The radius handle sits east of the centre. */
function radiusPoint(sh: SurveyShape): LatLon {
  const k = Math.cos((sh.center.lat * Math.PI) / 180);
  return { lat: sh.center.lat, lon: sh.center.lon + (Math.max(1, sh.radius) / (6371000 * k)) * (180 / Math.PI) };
}
