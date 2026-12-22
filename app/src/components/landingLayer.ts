// The landing pattern on the Plan map: the loiter circle, the final with its
// glide slope, the touchdown point and (fixed-wing) the rollout, with handles
// to move it. Drag the touchdown to move the whole pattern; drag the loiter to
// swing the final around the touchdown and change its length. Driven by store
// subscriptions, outside React, like the survey layer.
import L from "leaflet";
import i18n from "../i18n";
import { useApp } from "../lib/store";
import { isRoutePoint } from "../lib/mission";
import { fmtNum, unitOf } from "../lib/units";
import { landingGeometry, withLoiterAt } from "../lib/landing";
import { landingInsertion, useLanding } from "../lib/landingState";
import type { LatLon } from "../lib/survey";

const AREA = "#f97316";
const PATH = "#22d3ee";

const handleIcon = (kind: "land" | "loiter") =>
  L.divIcon({
    className: "",
    html: `<div class="mvx-survey-h mvx-landing-${kind}"></div>`,
    iconSize: [16, 16],
    iconAnchor: [8, 8],
  });

const labelIcon = (text: string) =>
  L.divIcon({ className: "", html: `<div class="mvx-landing-label">${text}</div>`, iconSize: [0, 0], iconAnchor: [0, 0] });

const ll = (p: LatLon): L.LatLngExpression => [p.lat, p.lon];

/** Attach the landing layer to the Plan map. Returns a cleanup function. */
export function landingLayer(map: L.Map): () => void {
  const group = L.layerGroup().addTo(map);
  const circle = L.circle([0, 0], { radius: 1, color: AREA, weight: 2, dashArray: "6 5", fillOpacity: 0.05, interactive: false });
  const pad = L.circle([0, 0], { radius: 8, color: PATH, weight: 2, fillOpacity: 0.15, interactive: false });
  const final = L.polyline([], { color: PATH, weight: 3, opacity: 0.95, interactive: false }).addTo(group);
  const rollout = L.polyline([], { color: PATH, weight: 2, opacity: 0.5, dashArray: "2 5", interactive: false }).addTo(group);
  const approach = L.polyline([], { color: PATH, weight: 1.2, opacity: 0.6, dashArray: "3 5", interactive: false }).addTo(group);
  const slopeLabel = L.marker([0, 0], { icon: labelIcon(""), interactive: false, keyboard: false });
  const loiterLabel = L.marker([0, 0], { icon: labelIcon(""), interactive: false, keyboard: false });
  let land: L.Marker | null = null;
  let loiter: L.Marker | null = null;
  let dragging: L.Marker | null = null;

  const build = () => {
    land = L.marker([0, 0], { icon: handleIcon("land"), draggable: true, zIndexOffset: 950, keyboard: false });
    land.bindTooltip(i18n.t("landing.map.touchdown"), { direction: "top", offset: [0, -9] });
    land.on("dragstart", () => (dragging = land));
    land.on("dragend", () => (dragging = null));
    land.on("drag", () => {
      const p = useLanding.getState().pattern;
      const q = land!.getLatLng();
      if (p) useLanding.getState().set({ pattern: { ...p, land: { lat: q.lat, lon: q.lng } } });
    });
    loiter = L.marker([0, 0], { icon: handleIcon("loiter"), draggable: true, zIndexOffset: 940, keyboard: false });
    loiter.bindTooltip(i18n.t("landing.map.loiter"), { direction: "top", offset: [0, -9] });
    loiter.on("dragstart", () => (dragging = loiter));
    loiter.on("dragend", () => {
      dragging = null;
      sync();
    });
    loiter.on("drag", () => {
      const p = useLanding.getState().pattern;
      const q = loiter!.getLatLng();
      if (p) useLanding.getState().set({ pattern: withLoiterAt(p, { lat: q.lat, lon: q.lng }) });
    });
    for (const m of [land, loiter]) m.on("click", (e) => L.DomEvent.stop(e));
    group.addLayer(land).addLayer(loiter);
  };

  /** Bring a newly opened pattern into view, if it isn't already. */
  const reveal = () => {
    const p = useLanding.getState().pattern;
    if (!p) return;
    const g = landingGeometry(p);
    const b = L.latLngBounds([ll(p.land), ll(g.exit), ll(g.loiter)]).pad(0.15);
    b.extend(L.latLng(g.loiter.lat, g.loiter.lon).toBounds(2.4 * p.radius));
    if (map.getBounds().contains(b)) return;
    // Put down with a click: that place stays under the mouse, and the map only steps back.
    if (map.getBounds().contains(ll(p.land))) {
      const at = map.latLngToContainerPoint(ll(p.land));
      const size = map.getSize();
      const [nw, se] = [map.latLngToContainerPoint(b.getNorthWest()), map.latLngToContainerPoint(b.getSouthEast())];
      const k = Math.max((at.x - nw.x) / Math.max(60, at.x - 100), (se.x - at.x) / Math.max(60, size.x - at.x - 340), (at.y - nw.y) / Math.max(60, at.y - 60), (se.y - at.y) / Math.max(60, size.y - at.y - 20));
      if (k > 1) map.setZoomAround(ll(p.land), Math.max(map.getMinZoom(), map.getZoom() - Math.min(4, Math.ceil(Math.log2(k)))));
      return;
    }
    map.fitBounds(b, { paddingTopLeft: [40, 40], paddingBottomRight: [340, 40], maxZoom: 17 });
  };

  const sync = () => {
    const p = useLanding.getState().pattern;
    if (!p) {
      if (land) group.removeLayer(land);
      if (loiter) group.removeLayer(loiter);
      land = loiter = null;
      for (const l of [final, rollout, approach]) l.setLatLngs([]);
      for (const l of [circle, pad, slopeLabel, loiterLabel]) l.remove();
      return;
    }
    if (!land) build();
    const g = landingGeometry(p);
    if (land !== dragging) land!.setLatLng(ll(p.land));
    // The loiter handle follows the pattern, except while it is dragged (it
    // keeps a minimum distance, so the circle may sit off the cursor).
    if (loiter !== dragging) loiter!.setLatLng(ll(g.loiter));
    if (p.loiter) {
      circle.setLatLng(ll(g.loiter)).setRadius(Math.max(1, p.radius));
      if (!group.hasLayer(circle)) group.addLayer(circle);
    } else circle.remove();
    if (p.kind === "vtol") {
      pad.setLatLng(ll(p.land));
      if (!group.hasLayer(pad)) group.addLayer(pad);
    } else pad.remove();
    final.setLatLngs([ll(g.exit), ll(p.land)]);
    rollout.setLatLngs(p.kind === "fixedwing" ? [ll(p.land), ll(g.rollout)] : []);
    // Where the plane comes from: the last positioned row before the landing.
    const app = useApp.getState();
    const at = landingInsertion(app.mission, useLanding.getState().block).at;
    let from: LatLon | null = null;
    for (let i = Math.min(at, app.mission.length) - 1; i >= 0; i--) {
      const it = app.mission[i];
      if (isRoutePoint(it) || (i === 0 && it.x !== 0)) {
        from = { lat: it.x, lon: it.y };
        break;
      }
    }
    approach.setLatLngs(from ? [ll(from), ll(p.loiter ? g.loiter : g.exit)] : []);
    // Labels: the glide (or transition) halfway down the final, the loiter altitude at the circle.
    const mid = { lat: (g.exit.lat + p.land.lat) / 2, lon: (g.exit.lon + p.land.lon) / 2 };
    const dist = `${fmtNum("dist", p.final, 0)} ${unitOf("dist")}`;
    const text = p.kind === "fixedwing" ? `${g.slope.toFixed(1)}° · ${dist}` : `${i18n.t("landing.map.vtol")} · ${dist}`;
    slopeLabel.setLatLng(ll(mid)).setIcon(labelIcon(text));
    loiterLabel.setLatLng(ll(g.loiter)).setIcon(labelIcon(`${p.loiter ? "⟳ " : ""}${fmtNum("alt", p.approachAlt, 0)} ${unitOf("alt")}`));
    if (!group.hasLayer(slopeLabel)) group.addLayer(slopeLabel);
    if (!group.hasLayer(loiterLabel)) group.addLayer(loiterLabel);
  };

  let raf = 0;
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(() => ((raf = 0), sync()));
  };
  const unsubs = [
    useLanding.subscribe((s, prev) => {
      if (s.pattern && !prev.pattern) reveal();
      if (s.pattern !== prev.pattern || s.block !== prev.block) schedule();
    }),
    useApp.subscribe((s, prev) => {
      if (s.mission !== prev.mission && useLanding.getState().pattern) schedule();
    }),
  ];
  sync();

  return () => {
    cancelAnimationFrame(raf);
    unsubs.forEach((u) => u());
    group.remove();
  };
}
