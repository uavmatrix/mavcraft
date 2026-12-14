// The package delivery on the Plan map: a draggable drop point with a ring
// and a label (method and drop height), and a dashed line from where the
// vehicle comes from. A click elsewhere on the map also moves the point
// (lib/planClick.ts). Driven by store subscriptions, outside React, like the
// landing layer.
import L from "leaflet";
import i18n from "../i18n";
import { useApp } from "../lib/store";
import { isNavWithPosition } from "../lib/mission";
import { fmtNum, unitOf } from "../lib/units";
import { deliveryInsertion, useDelivery } from "../lib/deliveryState";
import type { LatLon } from "../lib/survey";

const AREA = "#f97316";
const PATH = "#22d3ee";

const ll = (p: LatLon): L.LatLngExpression => [p.lat, p.lon];

const pointIcon = L.divIcon({
  className: "",
  html: `<div class="mvx-delivery-h"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/><path d="m3.3 7 8.7 5 8.7-5"/></svg></div>`,
  iconSize: [24, 24],
  iconAnchor: [12, 12],
});

const labelIcon = (text: string) => L.divIcon({ className: "", html: `<div class="mvx-landing-label">${text}</div>`, iconSize: [0, 0], iconAnchor: [0, -16] });

/** Attach the delivery layer to the Plan map. Returns a cleanup function. */
export function deliveryLayer(map: L.Map): () => void {
  const group = L.layerGroup().addTo(map);
  const ring = L.circle([0, 0], { radius: 6, color: AREA, weight: 2, dashArray: "4 4", fillOpacity: 0.08, interactive: false });
  const approach = L.polyline([], { color: PATH, weight: 1.5, opacity: 0.7, dashArray: "3 5", interactive: false });
  const label = L.marker([0, 0], { icon: labelIcon(""), interactive: false, keyboard: false });
  let point: L.Marker | null = null;
  let dragging = false;

  const build = () => {
    point = L.marker([0, 0], { icon: pointIcon, draggable: true, zIndexOffset: 950, keyboard: false });
    point.bindTooltip(i18n.t("delivery.map.point"), { direction: "top", offset: [0, -12] });
    point.on("dragstart", () => (dragging = true));
    point.on("dragend", () => (dragging = false));
    point.on("drag", () => {
      const d = useDelivery.getState().delivery;
      const q = point!.getLatLng();
      if (d) useDelivery.getState().set({ delivery: { ...d, at: { lat: q.lat, lon: q.lng } } });
    });
    point.on("click", (e) => L.DomEvent.stop(e));
    group.addLayer(point);
  };

  const reveal = () => {
    const d = useDelivery.getState().delivery;
    if (d && !map.getBounds().pad(-0.1).contains(ll(d.at))) map.panTo(ll(d.at));
  };

  const sync = () => {
    const d = useDelivery.getState().delivery;
    if (!d) {
      if (point) group.removeLayer(point);
      point = null;
      for (const l of [ring, approach, label]) l.remove();
      return;
    }
    if (!point) build();
    if (!dragging) point!.setLatLng(ll(d.at));
    ring.setLatLng(ll(d.at));
    // Where the vehicle comes from: the last positioned row before the delivery.
    const app = useApp.getState();
    const at = deliveryInsertion(app.mission, useDelivery.getState().block).at;
    let from: LatLon | null = null;
    for (let i = Math.min(at, app.mission.length) - 1; i >= 0; i--) {
      const it = app.mission[i];
      if (isNavWithPosition(it) || (i === 0 && it.x !== 0)) {
        from = { lat: it.x, lon: it.y };
        break;
      }
    }
    approach.setLatLngs(from ? [ll(from), ll(d.at)] : []);
    const alt = (m: number) => `${fmtNum("alt", m, 0)} ${unitOf("alt")}`;
    const text = d.method === "place" ? i18n.t("delivery.map.place") : `${i18n.t(`delivery.method.${d.method}`)} · ${alt(d.dropAlt)}`;
    label.setLatLng(ll(d.at)).setIcon(labelIcon(text));
    for (const l of [ring, approach, label]) if (!group.hasLayer(l)) group.addLayer(l);
  };

  let raf = 0;
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(() => ((raf = 0), sync()));
  };
  const unsubs = [
    useDelivery.subscribe((s, prev) => {
      if (s.delivery && (!prev.delivery || s.block !== prev.block)) reveal();
      if (s.delivery !== prev.delivery || s.block !== prev.block) schedule();
    }),
    useApp.subscribe((s, prev) => {
      if (s.mission !== prev.mission && useDelivery.getState().delivery) schedule();
    }),
  ];
  sync();

  return () => {
    cancelAnimationFrame(raf);
    unsubs.forEach((u) => u());
    group.remove();
  };
}
