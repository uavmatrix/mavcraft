// The survey on the Plan map: its area (polygon, corridor line or structure
// circle) with handles to shape it, and a live preview of the flight path.
// Driven by store subscriptions, outside React. Handles are kept while their
// count stays the same, so a drag is never interrupted by a redraw.
import L from "leaflet";
import i18n from "../i18n";
import { useApp } from "../lib/store";
import { planSurvey, type LatLon, type SurveyShape } from "../lib/survey";
import { insertion, startPoint, useSurvey, useSurveyPrefs } from "../lib/surveyState";

const AREA = "#f97316";
const PATH = "#22d3ee";

const handleIcon = (kind: "vertex" | "mid" | "center" | "radius") =>
  L.divIcon({
    className: "",
    html: `<div class="mvx-survey-h mvx-survey-${kind}"></div>`,
    iconSize: kind === "mid" ? [10, 10] : [14, 14],
    iconAnchor: kind === "mid" ? [5, 5] : [7, 7],
  });

const ll = (p: LatLon): L.LatLngExpression => [p.lat, p.lon];
const pt = (l: L.LatLng): LatLon => ({ lat: l.lat, lon: l.lng });

/** Attach the survey layer to the Plan map. Returns a cleanup function. */
export function surveyLayer(map: L.Map): () => void {
  const group = L.layerGroup().addTo(map);
  const area = L.polygon([], { color: AREA, weight: 2, fillOpacity: 0.08, interactive: false }).addTo(group);
  const line = L.polyline([], { color: AREA, weight: 2, dashArray: "6 4", interactive: false }).addTo(group);
  const structure = L.circle([0, 0], { radius: 1, color: AREA, weight: 2, fillOpacity: 0.15, interactive: false });
  const path = L.polyline([], { color: PATH, weight: 1.6, opacity: 0.95, interactive: false }).addTo(group);
  const approach = L.polyline([], { color: PATH, weight: 1.2, opacity: 0.6, dashArray: "3 5", interactive: false }).addTo(group);
  const handles = L.layerGroup().addTo(group);
  let vertices: L.Marker[] = [];
  let mids: L.Marker[] = [];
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
  const build = (sh: SurveyShape) => {
    handles.clearLayers();
    vertices = [];
    mids = [];
    center = null;
    radius = null;
    const closed = sh.kind === "grid";
    if (sh.kind === "structure") {
      center = L.marker(ll(sh.center), { icon: handleIcon("center"), draggable: true, zIndexOffset: 900, keyboard: false });
      center.bindTooltip(i18n.t("survey.map.center"), { direction: "top", offset: [0, -8] });
      center.on("drag", () => {
        const cur = useSurvey.getState().shape;
        if (cur) setShape({ ...cur, center: pt(center!.getLatLng()) });
      });
      radius = L.marker(ll(radiusPoint(sh)), { icon: handleIcon("radius"), draggable: true, zIndexOffset: 900, keyboard: false });
      radius.bindTooltip(i18n.t("survey.map.radius"), { direction: "top", offset: [0, -8] });
      radius.on("drag", () => {
        const cur = useSurvey.getState().shape;
        if (cur) setShape({ ...cur, radius: Math.max(1, Math.round(map.distance(ll(cur.center), radius!.getLatLng()))) });
      });
      handles.addLayer(center).addLayer(radius);
      return;
    }
    sh.pts.forEach((p, i) => {
      const m = L.marker(ll(p), { icon: handleIcon("vertex"), draggable: true, zIndexOffset: 900, keyboard: false });
      m.bindTooltip(i18n.t("survey.map.vertex"), { direction: "top", offset: [0, -8] });
      m.on("dragstart", () => (dragging = m));
      m.on("dragend", () => (dragging = null));
      m.on("drag", () => {
        const cur = useSurvey.getState().shape;
        if (!cur) return;
        const pts = cur.pts.slice();
        pts[i] = pt(m.getLatLng());
        setShape({ ...cur, pts });
      });
      // Right-click (or long-press) removes a point while enough remain.
      m.on("contextmenu", (e) => {
        L.DomEvent.stop(e);
        const cur = useSurvey.getState().shape;
        if (!cur || cur.pts.length <= (closed ? 3 : 2)) return;
        setShape({ ...cur, pts: cur.pts.filter((_, j) => j !== i) });
      });
      m.on("click", (e) => L.DomEvent.stop(e));
      vertices.push(m);
      handles.addLayer(m);
    });
    const n = closed ? sh.pts.length : sh.pts.length - 1;
    for (let i = 0; i < n; i++) {
      const a = sh.pts[i];
      const b = sh.pts[(i + 1) % sh.pts.length];
      const m = L.marker(ll(midOf(a, b)), { icon: handleIcon("mid"), draggable: true, zIndexOffset: 800, keyboard: false, opacity: 0.85 });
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
        const pts = cur.pts.slice();
        if (!inserted) {
          pts.splice(i + 1, 0, pt(m.getLatLng()));
          inserted = true;
          // Don't rebuild mid-drag: this handle now stands for the new point.
          builtFor = key({ ...cur, pts });
        } else pts[i + 1] = pt(m.getLatLng());
        setShape({ ...cur, pts });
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
        const pts = cur.pts.slice();
        pts.splice(i + 1, 0, midOf(cur.pts[i], cur.pts[(i + 1) % cur.pts.length]));
        setShape({ ...cur, pts });
      });
      mids.push(m);
      handles.addLayer(m);
    }
  };

  const key = (sh: SurveyShape) => `${sh.kind}:${sh.kind === "structure" ? 1 : sh.pts.length}`;

  const sync = () => {
    const sh = useSurvey.getState().shape;
    if (!sh) {
      area.setLatLngs([]);
      line.setLatLngs([]);
      path.setLatLngs([]);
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
        sh.pts.forEach((p, i) => {
          const m = vertices[i];
          if (m && m !== dragging) m.setLatLng(ll(p));
        });
        mids.forEach((m, i) => {
          const a = sh.pts[i];
          const b = sh.pts[(i + 1) % sh.pts.length];
          if (a && b) m.setLatLng(ll(midOf(a, b)));
        });
      }
    }
    area.setLatLngs(sh.kind === "grid" ? sh.pts.map(ll) : []);
    line.setLatLngs(sh.kind === "corridor" ? sh.pts.map(ll) : []);
    if (sh.kind === "structure") {
      structure.setLatLng(ll(sh.center)).setRadius(Math.max(1, sh.radius));
      if (!group.hasLayer(structure)) group.addLayer(structure);
    } else structure.remove();
    // The flight preview, from where the vehicle is before the survey.
    const s = useSurveyPrefs.getState();
    const app = useApp.getState();
    const st = useSurvey.getState();
    const at = insertion(app.mission, st.block, []).at;
    const from = startPoint(app.mission, at);
    const plan = planSurvey(sh, s, from);
    const pts: L.LatLngExpression[] = [];
    for (const p of plan.passes) {
      if (p.leadIn) pts.push(ll(p.leadIn));
      for (const q of p.pts) pts.push(ll(q));
      if (p.leadOut) pts.push(ll(p.leadOut));
    }
    path.setLatLngs(pts);
    approach.setLatLngs(from && pts.length ? [ll(from), pts[0]] : []);
  };

  // Coalesce bursts (a drag fires many events) into one redraw per frame.
  let raf = 0;
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(() => ((raf = 0), sync()));
  };
  const unsubs = [
    useSurvey.subscribe((s, p) => {
      if (s.shape !== p.shape || s.block !== p.block) schedule();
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
