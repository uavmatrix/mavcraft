// Simulator home pin on the Fly map: shown while the Simulator drawer is open.
// Drag it to move where the simulated vehicles start; the line shows the
// heading they start with. See lib/sitl.ts.
import L from "leaflet";
import i18n from "../i18n";
import { useApp } from "../lib/store";
import { setSimHome, simHome, useSimPrefs } from "../lib/sitl";
import { destination } from "../lib/geo";

const COLOR = "#f97316";

const pinIcon = () =>
  L.divIcon({
    className: "",
    html: `<svg width="30" height="36" viewBox="0 0 24 30" style="filter:drop-shadow(0 1px 2px #000a)"><path d="M12 29s9-8.5 9-16A9 9 0 0 0 3 13c0 7.5 9 16 9 16z" fill="${COLOR}" stroke="#0a0a0a" stroke-width="1.2"/><circle cx="12" cy="12.5" r="3.4" fill="#0a0a0a"/></svg>`,
    iconSize: [30, 36],
    iconAnchor: [15, 35],
  });

export function simLayer(map: L.Map) {
  const group = L.layerGroup();
  const pin = L.marker([0, 0], { icon: pinIcon(), draggable: true, keyboard: false, zIndexOffset: 900, autoPan: true });
  pin.bindTooltip("", { direction: "right", offset: [14, -20], className: "mvx-measure", permanent: true });
  const heading = L.polyline([], { color: COLOR, weight: 2, opacity: 0.9, interactive: false });
  group.addLayer(heading).addLayer(pin);
  let dragging = false;
  let last: { lat: number; lon: number } | null = null;

  const place = (lat: number, lon: number) => {
    pin.setLatLng([lat, lon]);
    const hdg = useSimPrefs.getState().heading;
    // Long enough to read at any zoom: about 60 px.
    const metres = 60 * (40075016 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, map.getZoom() + 8);
    const tip = destination(lat, lon, hdg, metres);
    heading.setLatLngs([
      [lat, lon],
      [tip.lat, tip.lon],
    ]);
    pin.setTooltipContent(i18n.t("sim.pin"));
  };
  const sync = () => {
    const open = useApp.getState().drawer === "sim";
    if (!open) {
      last = null;
      group.remove();
      return;
    }
    if (!map.hasLayer(group)) group.addTo(map);
    if (dragging) return;
    const h = simHome();
    const moved = !last || last.lat !== h.lat || last.lon !== h.lon;
    last = h;
    place(h.lat, h.lon);
    // Opened, or moved from elsewhere (Plan, the map menu, the vehicle's home): bring the pin into view.
    if (moved && !map.getBounds().pad(-0.05).contains([h.lat, h.lon])) map.setView([h.lat, h.lon], Math.max(map.getZoom(), 15), { animate: false });
  };
  pin.on("dragstart", () => (dragging = true));
  pin.on("drag", () => {
    const ll = pin.getLatLng();
    place(ll.lat, ll.lng);
  });
  pin.on("dragend", () => {
    dragging = false;
    const ll = pin.getLatLng();
    setSimHome(ll.lat, ll.lng);
  });
  map.on("zoomend", sync);
  const un1 = useApp.subscribe((s, p) => {
    if (s.drawer !== p.drawer) sync();
    // Not picked: the pin follows the drone's home (it arrives a little after connecting).
    else if (s.drawer === "sim" && !dragging && s.t !== p.t && last) {
      const h = simHome();
      if (h.lat !== last.lat || h.lon !== last.lon) sync();
    }
  });
  const un2 = useSimPrefs.subscribe(sync);
  sync();
  return {
    remove() {
      un1();
      un2();
      map.off("zoomend", sync);
      group.remove();
    },
  };
}
