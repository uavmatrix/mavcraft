// The wind next to the active vehicle on the Fly map: a small arrow just outside
// the icon on the side the wind comes from, pointing the way it blows, with the
// speed beyond its tail. Its own pane under the vehicle labels; it never takes
// clicks. Only the DOM that changed is touched, a few times a second at most.
import L from "leaflet";
import { live, useApp } from "../lib/store";
import { isStale } from "../lib/staleness";
import { CALM_MS, fmtWindFrom, fmtWindSpeed, windOf, windTo } from "../lib/wind";
import { ICON_R } from "../lib/vehicleLabel";
import { ICON_SCALE } from "../lib/iconSize";
import { vehicleIconSize } from "../lib/fleet";
import { useUnits } from "../lib/units";
import i18n from "../i18n";

const PANE = "mvxWind";

const ARROW = `<svg width="22" height="22" viewBox="-11 -11 22 22" aria-hidden="true"><path d="M0 10V-3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M0-10.5L-4.6-3H4.6Z" fill="currentColor"/></svg>`;

/** Where the arrow and the speed sit around the icon, px from its centre (screen y down). */
export function windSpots(from: number, iconR: number): { arrow: [number, number]; text: [number, number] } {
  const a = (from * Math.PI) / 180;
  const at = (r: number): [number, number] => [Math.round(Math.sin(a) * r), Math.round(-Math.cos(a) * r)];
  return { arrow: at(iconR + 15), text: at(iconR + 42) };
}

/** `activeAt`: where the active vehicle's marker is drawn now (it eases between fixes). */
export function windLayer(map: L.Map, activeAt: () => L.LatLng | null) {
  if (!map.getPane(PANE)) {
    const p = map.createPane(PANE);
    // Above the markers (600), under the vehicle labels (640).
    p.style.zIndex = "630";
    p.style.pointerEvents = "none";
  }
  const marker = L.marker([0, 0], {
    pane: PANE,
    interactive: false,
    keyboard: false,
    icon: L.divIcon({
      className: "mvx-wind-anchor",
      html: `<div class="mvx-wind"><span class="mvx-wind-arrow">${ARROW}</span><span class="mvx-wind-text"></span></div>`,
      iconSize: [0, 0],
      iconAnchor: [0, 0],
    }),
  });
  let shown = false;
  let lastKey = "";
  let lastText = 0;

  const hide = () => {
    if (shown) marker.remove();
    shown = false;
    lastKey = "";
  };

  const frame = () => {
    const tel = live.t;
    const at = activeAt();
    const wind = windOf(tel);
    if (!useApp.getState().settings.mapWind || !tel || !at || !wind || isStale(tel, live.at, performance.now())) return hide();
    const ll = marker.getLatLng();
    if (ll.lat !== at.lat || ll.lng !== at.lng) marker.setLatLng(at);
    if (!shown) {
      marker.addTo(map);
      shown = true;
    }
    // The arrow turns smoothly enough at 4 Hz; wind estimates change slowly.
    const now = performance.now();
    if (now - lastText < 250 && lastKey) return;
    lastText = now;
    const calm = wind.speed < CALM_MS;
    const r = Math.round(ICON_R * ICON_SCALE[vehicleIconSize(tel.sysid)]);
    const from = Math.round(wind.from);
    const text = calm ? i18n.t("hud.windCalm") : fmtWindSpeed(wind.speed);
    const key = `${from}|${text}|${r}|${calm}|${useUnits.getState().speed}`;
    if (key === lastKey) return;
    lastKey = key;
    const el = marker.getElement()?.firstElementChild as HTMLElement | null;
    if (!el) return;
    const sp = windSpots(from, r);
    const arrow = el.firstElementChild as HTMLElement;
    const label = el.lastElementChild as HTMLElement;
    arrow.style.display = calm ? "none" : "";
    arrow.style.transform = `translate(${sp.arrow[0]}px, ${sp.arrow[1]}px) translate(-50%, -50%) rotate(${windTo(from)}deg)`;
    label.style.transform = `translate(${calm ? sp.arrow[0] : sp.text[0]}px, ${calm ? sp.arrow[1] : sp.text[1]}px) translate(-50%, -50%)`;
    label.textContent = text;
    el.title = calm ? text : `${fmtWindFrom(from)} ${text}`;
  };

  return { frame, remove: () => marker.remove() };
}
