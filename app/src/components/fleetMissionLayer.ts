// "Send to fleet" on the Plan map: each vehicle's own route in its colour,
// dashed, from where it stands (its name on hover), and a warning
// ring where two routes come closer than the minimum. Driven by the store,
// outside React, like the survey and landing layers.
import L from "leaflet";
import i18n from "../i18n";
import { useFleetMission, useSyncPrefs } from "../lib/fleetMission";
import { vehicleColor, vehicleName } from "../lib/fleet";
import { isNavWithPosition } from "../lib/mission";
import { fmtDist } from "../lib/units";

const startIcon = (color: string) =>
  L.divIcon({
    className: "",
    html: `<div style="width:12px;height:12px;border-radius:50%;background:${color};border:2px solid #111;box-shadow:0 0 0 1px ${color}"></div>`,
    iconSize: [12, 12],
    iconAnchor: [6, 6],
  });

/** Attach the layer to the Plan map. Returns a cleanup function. */
export function fleetMissionLayer(map: L.Map): () => void {
  const group = L.layerGroup().addTo(map);
  let fitted = false;

  const draw = () => {
    group.clearLayers();
    const st = useFleetMission.getState();
    if (!st.open || !st.plan) {
      fitted = false;
      return;
    }
    const pts: L.LatLng[] = [];
    for (const r of st.plan.rows) {
      const color = vehicleColor(r.sysid);
      const route: L.LatLngExpression[] = [[r.track[0].lat, r.track[0].lon]];
      for (const it of r.items.slice(1)) if (isNavWithPosition(it)) route.push([it.x, it.y]);
      const line = L.polyline(route, { color, weight: 2.5, opacity: 0.95, dashArray: "7 5", interactive: false });
      group.addLayer(line);
      pts.push(...line.getLatLngs() as L.LatLng[]);
      for (const it of r.items.slice(1)) {
        if (!isNavWithPosition(it)) continue;
        group.addLayer(L.circleMarker([it.x, it.y], { radius: 3, color, weight: 1, fillColor: color, fillOpacity: 0.9, interactive: false }));
      }
      // Where it takes off; its name on hover (names of close vehicles would overlap).
      const start = L.marker([r.track[0].lat, r.track[0].lon], { icon: startIcon(color), keyboard: false });
      start.bindTooltip(vehicleName(r.sysid), { direction: "top", offset: [0, -6] });
      group.addLayer(start);
    }
    const c = st.plan.closest[0];
    if (c && st.plan.tooClose) {
      const ring = L.circle([c.lat, c.lon], { radius: Math.max(useSyncPrefs.getState().minSep, 8), color: "#ef4444", weight: 2, fillOpacity: 0.12, interactive: false });
      ring.bindTooltip(i18n.t("fleetMission.mapTooClose", { dist: fmtDist(c.dist), a: vehicleName(c.a), b: vehicleName(c.b) }), { permanent: true, direction: "top", className: "mvx-landing-label" });
      group.addLayer(ring);
    }
    // Bring the routes into view once, when the card opens.
    if (!fitted && pts.length > 1) {
      fitted = true;
      const b = L.latLngBounds(pts).pad(0.15);
      if (!map.getBounds().contains(b)) map.fitBounds(b, { paddingTopLeft: [40, 40], paddingBottomRight: [360, 40], maxZoom: 18 });
    }
  };

  draw();
  const unsub = useFleetMission.subscribe((s, p) => (s.plan !== p.plan || s.open !== p.open) && draw());
  return () => {
    unsub();
    group.remove();
  };
}
