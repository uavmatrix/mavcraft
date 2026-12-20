// The wind next to the active vehicle on the Fly map: a small arrow just outside
// the icon on the side the wind comes from, pointing the way it blows, with the
// speed beyond its tail. Its own pane under the vehicle labels; it never takes
// clicks. Only the DOM that changed is touched, a few times a second at most.
import L from "leaflet";
import { live, useApp } from "../lib/store";
import { isStale } from "../lib/staleness";
import { CALM_MS, fmtWindFrom, fmtWindSpeed, windOf, windSpots, windTo, type Box } from "../lib/wind";
import { ICON_R } from "../lib/vehicleLabel";
import { ICON_SCALE } from "../lib/iconSize";
import { vehicleIconSize } from "../lib/fleet";
import { useUnits } from "../lib/units";
import i18n from "../i18n";

const PANE = "mvxWind";

const ARROW = `<svg width="22" height="22" viewBox="-11 -11 22 22" aria-hidden="true"><path d="M0 10V-3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M0-10.5L-4.6-3H4.6Z" fill="currentColor"/></svg>`;

/**
 * `activeAt`: where the active vehicle's marker is drawn now (it eases between
 * fixes). `avoid`: boxes around the icon the wind keeps clear of (the vehicle
 * label, the "No GPS" note), px from the icon's centre.
 */
export function windLayer(map: L.Map, activeAt: () => L.LatLng | null, avoid: () => readonly (Box | null)[] = () => []) {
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
    const boxes = avoid();
    const key = `${from}|${text}|${r}|${calm}|${useUnits.getState().speed}|${boxes.map((b) => (b ? `${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.w)},${Math.round(b.h)}` : "-")).join(";")}`;
    if (key === lastKey) return;
    lastKey = key;
    const el = marker.getElement()?.firstElementChild as HTMLElement | null;
    if (!el) return;
    const arrow = el.firstElementChild as HTMLElement;
    const chip = el.lastElementChild as HTMLElement;
    if (chip.textContent !== text) chip.textContent = text;
    const sp = windSpots(from, r, { w: chip.offsetWidth, h: chip.offsetHeight }, calm, boxes);
    arrow.style.display = calm ? "none" : "";
    arrow.style.transform = `translate(${sp.arrow[0]}px, ${sp.arrow[1]}px) translate(-50%, -50%) rotate(${windTo(from)}deg)`;
    chip.style.transform = `translate(${sp.text[0]}px, ${sp.text[1]}px) translate(-50%, -50%)`;
    el.title = calm ? text : `${fmtWindFrom(from)} ${text}`;
  };

  return { frame, remove: () => marker.remove() };
}

/**
 * The "No GPS · last known" note drawn under a vehicle icon (`.mvx-nogps::before`),
 * as a box in px from the icon's centre, or null when the icon has none.
 */
export function noGpsNoteBox(el: HTMLElement | null | undefined): Box | null {
  if (!el || !el.classList.contains("mvx-nogps") || !el.dataset.nogps) return null;
  const cs = getComputedStyle(el, "::before");
  let w = parseFloat(cs.width);
  let h = parseFloat(cs.height);
  // Add padding unless the width already holds it; a rough size if it's unresolved.
  if (Number.isFinite(w) && Number.isFinite(h)) {
    if (cs.boxSizing !== "border-box") {
      w += parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) || 0;
      h += parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) || 0;
    }
  } else {
    w = el.dataset.nogps.length * 6 + 12;
    h = 15;
  }
  const half = el.offsetHeight / 2;
  // Matches `top: calc(100% + 3px)` and the centring transform in styles.css.
  return { x: -w / 2, y: half + 3, w, h };
}
