// Proximity on the Fly map: what the vehicle's proximity sensors see, drawn
// around the vehicle to scale (obstacle arcs with a shadow behind them, the
// avoidance margin as a dashed red ring). One marker that follows the vehicle
// every frame; its picture is rebuilt only when the data or the zoom change,
// and turned with the heading by CSS.
import L from "leaflet";
import type { ProximityView, Telemetry } from "../lib/core";
import { LEVEL_COLOR, arcPath, hasData, sectorLevel, useProximity, watchProximity, wedgePath } from "../lib/proximity";
import { useApp } from "../lib/store";
import { pxPerMetre } from "./headingLines";

/** Biggest picture drawn, px from the centre (very close zooms). */
const MAX_PX = 1200;

/** The picture: body frame (nose up), centred on (r, r). */
export function proximitySvg(v: ProximityView, ppm: number): string {
  const reach = v.max_distance > 0 ? v.max_distance : Math.max(10, ...v.sectors.map((s) => s.distance ?? 0));
  const R = Math.min(MAX_PX, reach * ppm);
  const c = R + 4;
  const margin = v.avoidance.margin;
  const parts: string[] = [`<circle cx="${c}" cy="${c}" r="${R.toFixed(1)}" fill="none" stroke="#f97316" stroke-opacity=".35" stroke-width="1" stroke-dasharray="2 4"/>`];
  for (const s of v.sectors) {
    const lvl = sectorLevel(s, margin);
    if (lvl === "unknown" || lvl === "clear") continue;
    const gap = s.width >= 20 ? 2 : 0.3;
    const a0 = s.angle - s.width / 2 + gap;
    const a1 = s.angle + s.width / 2 - gap;
    const r = Math.min(R, s.distance! * ppm);
    const col = LEVEL_COLOR[lvl].replace("var(--bad)", "#ef4444").replace("var(--warn)", "#f59e0b").replace("var(--primary)", "#f97316");
    parts.push(`<path d="${wedgePath(c, c, r, R, a0, a1)}" fill="${col}" fill-opacity="${lvl === "ok" ? 0.08 : 0.16}"/>`);
    parts.push(`<path d="${arcPath(c, c, Math.max(r, 2), a0, a1)}" fill="none" stroke="${col}" stroke-width="3.5" stroke-linecap="round"/>`);
  }
  if (margin && margin > 0 && v.avoidance.enabled) {
    parts.push(`<circle cx="${c}" cy="${c}" r="${Math.min(R, margin * ppm).toFixed(1)}" fill="none" stroke="#ef4444" stroke-opacity=".75" stroke-width="1.2" stroke-dasharray="4 3"/>`);
  }
  const size = 2 * c;
  return `<svg data-proximity-map width="${size}" height="${size}" style="position:absolute;left:${-c}px;top:${-c}px;overflow:visible" viewBox="0 0 ${size} ${size}">${parts.join("")}</svg>`;
}

/** Add the layer to the Fly map. `frame` runs every display frame. */
export function proximityLayer(map: L.Map) {
  const marker = L.marker([0, 0], {
    icon: L.divIcon({ className: "", html: `<div class="mvx-prx" style="position:relative;width:0;height:0"></div>`, iconSize: [0, 0] }),
    interactive: false,
    keyboard: false,
    zIndexOffset: -100,
  });
  let stop: (() => void) | null = null;
  const sync = (on: boolean) => {
    if (on && !stop) stop = watchProximity();
    if (!on && stop) {
      stop();
      stop = null;
    }
  };
  sync(useApp.getState().settings.proximityMap);
  const unsub = useApp.subscribe((s, p) => s.settings.proximityMap !== p.settings.proximityMap && sync(s.settings.proximityMap));
  let drawn: ProximityView | null = null;
  let drawnZoom = NaN;
  let drawnHdg = NaN;
  let lat = NaN;
  let lon = NaN;

  return {
    frame(tel: Telemetry | null) {
      const v = useProximity.getState().view;
      const show = !!stop && !!tel?.has_position && hasData(v) && v.sysid === tel.sysid;
      if (!show) {
        if (map.hasLayer(marker)) marker.remove();
        drawn = null;
        return;
      }
      if (tel.lat !== lat || tel.lon !== lon) {
        lat = tel.lat;
        lon = tel.lon;
        marker.setLatLng([lat, lon]);
      }
      if (!map.hasLayer(marker)) {
        marker.addTo(map);
        drawn = null;
      }
      const el = marker.getElement()?.querySelector(".mvx-prx") as HTMLElement | null;
      if (!el) return;
      const zoom = map.getZoom();
      if (v !== drawn || zoom !== drawnZoom) {
        drawn = v;
        drawnZoom = zoom;
        el.innerHTML = proximitySvg(v, pxPerMetre(zoom, tel.lat));
      }
      if (tel.heading !== drawnHdg) {
        drawnHdg = tel.heading;
        el.style.transform = `rotate(${tel.heading}deg)`;
      }
    },
    remove() {
      unsub();
      sync(false);
      marker.remove();
    },
  };
}
