// Loiter radius preview on the Fly map: while the flight strip's Loiter
// radius popover is open, a dashed circle of the new radius around each
// target plane's loiter centre (from NAV_CONTROLLER_OUTPUT), with a chevron
// for the direction and, on the first plane, a handle that drags the radius.
// A plane that isn't circling yet gets the circle around itself. Driven from
// the map's animation loop; touches Leaflet only when something changed.
import L from "leaflet";
import i18n from "../i18n";
import { fleetLive, vehicleColor } from "../lib/fleet";
import { destination } from "../lib/geo";
import { distBearing } from "../lib/mapTools";
import { fmtDist } from "../lib/units";
import { loiterCentre, useLoiterDraft } from "../lib/loiterRadius";

/** Where the radius handle sits on the circle (degrees from north). */
const HANDLE_BRG = 90;

const handleIcon = (color: string) =>
  L.divIcon({
    // Dragging it must not close the popover it belongs to (FlightStrip).
    className: "mvx-keep-popover",
    html: `<div data-loiter-handle style="width:14px;height:14px;border-radius:50%;background:${color};border:2px solid #0a0a0a;box-shadow:0 0 0 1.5px ${color};cursor:ew-resize"></div>`,
    iconSize: [14, 14],
    iconAnchor: [7, 7],
  });

const arrowIcon = (color: string, cw: boolean) =>
  L.divIcon({
    className: "",
    html: `<svg viewBox="0 0 16 16" width="16" height="16" style="transform:rotate(${cw ? 90 : -90}deg)"><path d="M3 12 L8 3 L13 12 L8 9.5 Z" fill="${color}" stroke="#0a0a0a" stroke-width="1"/></svg>`,
    iconSize: [16, 16],
    iconAnchor: [8, 8],
  });

interface Ring {
  circle: L.Circle;
  arrow: L.Marker;
  key: string;
}

export function loiterLayer(map: L.Map) {
  const group = L.layerGroup().addTo(map);
  const rings = new Map<number, Ring>();
  let handle: L.Marker | null = null;
  let handleFor = 0;
  let dragging = false;
  let tipFor = NaN;
  // The centre the handle was dragged against (frozen while dragging).
  let dragCentre: { lat: number; lon: number } | null = null;

  const ensureHandle = (color: string) => {
    if (handle) return handle;
    const h = L.marker([0, 0], {
      icon: handleIcon(color),
      draggable: true,
      keyboard: false,
      zIndexOffset: 650,
      autoPan: false,
    });
    h.bindTooltip("", {
      direction: "right",
      offset: [10, 0],
      className: "mvx-measure",
    });
    h.on("dragstart", () => {
      dragging = true;
    });
    h.on("drag", () => {
      if (!dragCentre) return;
      const p = h.getLatLng();
      useLoiterDraft.getState().setRadius(distBearing([dragCentre.lat, dragCentre.lon], [p.lat, p.lng]).dist);
    });
    h.on("dragend", () => {
      dragging = false;
    });
    handle = h;
    return h;
  };

  const clear = () => {
    group.clearLayers();
    rings.clear();
    handle = null;
    dragCentre = null;
    tipFor = NaN;
  };

  const frame = () => {
    const d = useLoiterDraft.getState().draft;
    if (!d) {
      if (rings.size) clear();
      return;
    }
    const seen = new Set<number>();
    for (const sysid of d.sysids) {
      const v = fleetLive.vehicles.find((x) => x.sysid === sysid);
      if (!v?.has_position) continue;
      // Hold the centre still while the handle is dragged.
      const c = dragging && sysid === handleFor && dragCentre ? dragCentre : (loiterCentre(v) ?? { lat: v.lat, lon: v.lon });
      seen.add(sysid);
      const color = vehicleColor(sysid);
      let ring = rings.get(sysid);
      if (!ring) {
        ring = {
          circle: L.circle([c.lat, c.lon], {
            radius: d.radius,
            color,
            weight: 2,
            dashArray: "7 6",
            fillColor: color,
            fillOpacity: 0.05,
            interactive: false,
          }).addTo(group),
          arrow: L.marker([c.lat, c.lon], {
            icon: arrowIcon(color, d.clockwise),
            interactive: false,
            keyboard: false,
          }).addTo(group),
          key: "",
        };
        rings.set(sysid, ring);
      }
      // Rounded so telemetry noise doesn't redraw every frame.
      const key = `${c.lat.toFixed(6)},${c.lon.toFixed(6)},${d.radius},${d.clockwise}`;
      if (key !== ring.key) {
        const cwChanged = !ring.key.endsWith(String(d.clockwise));
        ring.key = key;
        ring.circle.setLatLng([c.lat, c.lon]).setRadius(d.radius);
        const top = destination(c.lat, c.lon, 0, d.radius);
        ring.arrow.setLatLng([top.lat, top.lon]);
        if (cwChanged) ring.arrow.setIcon(arrowIcon(color, d.clockwise));
      }
      if (!handle || handleFor === sysid || !d.sysids.includes(handleFor)) {
        const h = ensureHandle(color);
        if (!group.hasLayer(h)) h.addTo(group);
        handleFor = sysid;
        if (!dragging) {
          dragCentre = c;
          const at = destination(c.lat, c.lon, HANDLE_BRG, d.radius);
          const cur = h.getLatLng();
          if (Math.abs(cur.lat - at.lat) + Math.abs(cur.lng - at.lon) > 1e-7) h.setLatLng([at.lat, at.lon]);
        }
        if (tipFor !== d.radius) {
          tipFor = d.radius;
          h.setTooltipContent(`<b>${i18n.t("flightStrip.loiterTitle")} ${fmtDist(d.radius)}</b>`);
        }
      }
    }
    for (const [sysid, ring] of rings) {
      if (seen.has(sysid)) continue;
      group.removeLayer(ring.circle);
      group.removeLayer(ring.arrow);
      rings.delete(sysid);
    }
  };

  return {
    frame,
    remove: () => {
      group.remove();
    },
  };
}
