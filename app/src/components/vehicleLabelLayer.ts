// The always-on label above each vehicle on the Fly map, with the values the
// user picked (name, mode, battery, altitude...). Its own pane above the
// markers. Text is rebuilt a few times a second; the spots are worked out again
// ten times a second so labels in a fleet never cover each other or an icon.
import L from "leaflet";
import i18n from "../i18n";
import { activeVehicleColor, fleetLive, hasVehicleName, useFleet, vehicleColor, vehicleName } from "../lib/fleet";
import { live, useApp } from "../lib/store";
import { isStale, telemetryAge } from "../lib/staleness";
import { ICON_R, labelParts, noLinkAge, placeLabels, type LabelBox, type LabelSource, type Placed } from "../lib/vehicleLabel";
import { ICON_SCALE } from "../lib/iconSize";
import { vehicleIconSize } from "../lib/fleet";
import { mapSpot } from "../lib/mapSpot";

interface Entry {
  marker: L.Marker;
  html: string;
  w: number;
  h: number;
  wc: number;
  measured: boolean;
  place: string;
  /** Where it was put, relative to the vehicle, px; null while hidden. */
  box: { x: number; y: number; w: number; h: number } | null;
}

const PANE = "mvxVehicleLabels";

function esc(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/**
 * The label's inner markup. `noLinkMs`: how long the vehicle has been silent
 * (Infinity: never heard), undefined while live. With no link the dot turns
 * amber and breathes, and the values give way to the link's age.
 */
export function labelHtml(v: LabelSource, fields: readonly string[], color: string, noLinkMs?: number): string {
  const t = i18n.t.bind(i18n);
  const parts = labelParts(v, fields, t, noLinkMs);
  const silent = noLinkAge(v, noLinkMs);
  const name = fields.includes("name") || parts.length === 0 || silent !== undefined ? `<b>${esc(vehicleName(v.sysid))}</b>` : "";
  const rest = parts.map((p) => `<span${p.tone ? ` class="${p.tone}"` : ""}>${esc(p.text)}</span>`).join("");
  const dot = silent === undefined ? `<i style="background:${color}"></i>` : `<i class="${Number.isFinite(silent) ? "nolink" : "never"}"></i>`;
  return `${dot}${name}${rest ? `<em>${rest}</em>` : ""}`;
}

/**
 * Attach the labels; `activeAt` gives where the active vehicle's marker is
 * drawn (it eases between fixes), so its label stays glued to it.
 */
export function vehicleLabelLayer(map: L.Map, activeAt: () => L.LatLng | null) {
  if (!map.getPane(PANE)) {
    const p = map.createPane(PANE);
    // Above the markers (600), under tooltips (650).
    p.style.zIndex = "640";
    p.style.pointerEvents = "none";
  }
  const entries = new Map<number, Entry>();
  let activeId = -1;
  let lastText = 0;
  let lastPlace = 0;
  let cfgKey = "";
  let moved = true;
  const onMove = () => (moved = true);
  map.on("move zoomend resize", onMove);

  const drop = (id: number) => {
    entries.get(id)?.marker.remove();
    entries.delete(id);
  };

  const frame = () => {
    const s = useApp.getState().settings;
    const fleet = fleetLive.vehicles;
    const tel = live.t;
    // "With a fleet" also labels a lone vehicle the user gave a name.
    const many = fleet.length >= 2;
    const show = s.vehicleLabel === "always" || (s.vehicleLabel === "fleet" && (many || (!!tel && hasVehicleName(tel.sysid))));
    if (!show || s.vehicleLabelFields.length === 0) {
      activeId = -1;
      for (const id of [...entries.keys()]) drop(id);
      return;
    }
    const now = performance.now();
    const sel = useFleet.getState().selection;
    const key = `${s.vehicleLabelFields.join(",")}|${sel.join(",")}|${JSON.stringify(s.vehicleMeta)}|${many}|${s.vehicleIconSize}`;
    // A new icon size moves the labels too, even when nothing else did.
    if (key !== cfgKey) moved = true;
    const refresh = now - lastText > 250 || key !== cfgKey;
    if (refresh) {
      lastText = now;
      cfgKey = key;
    }
    // The active vehicle from its own (faster) telemetry; the rest from the fleet.
    const shown: { src: LabelSource; lat: number; lon: number; prio: number; noLink?: number }[] = [];
    activeId = mapSpot(tel) ? tel!.sysid : -1;
    const at = activeId >= 0 ? activeAt() : null;
    // The same watchdog as the HUD: silent for longer than the link allows.
    // Script values come with the fleet list, for the active vehicle too.
    const activeNamed = tel ? fleet.find((v) => v.sysid === tel.sysid)?.named : undefined;
    if (tel && at) shown.push({ src: activeNamed ? { ...tel, named: activeNamed } : tel, lat: at.lat, lon: at.lng, prio: 0, noLink: isStale(tel, live.at, now) ? telemetryAge(tel, live.at, now) : undefined });
    for (const v of fleet) {
      const spot = mapSpot(v);
      if (!spot || v.sysid === activeId || v.active) continue;
      const prio = sel.includes(v.sysid) ? 1 : v.health === "ok" ? 2 : v.health === "stale" ? 3 : 4;
      shown.push({ src: v, lat: spot.lat, lon: spot.lon, prio });
    }
    const seen = new Set<number>();
    for (const { src, lat, lon, noLink } of shown) {
      seen.add(src.sysid);
      let e = entries.get(src.sysid);
      if (!e) {
        const marker = L.marker([lat, lon], {
          pane: PANE,
          interactive: false,
          keyboard: false,
          icon: L.divIcon({ className: "mvx-vlabel-anchor", html: `<div class="mvx-vlabel" style="visibility:hidden"></div>`, iconSize: [0, 0], iconAnchor: [0, 0] }),
        }).addTo(map);
        e = { marker, html: "", w: 0, h: 0, wc: 0, measured: false, place: "", box: null };
        entries.set(src.sysid, e);
        moved = true;
      }
      const ll = e.marker.getLatLng();
      if (ll.lat !== lat || ll.lng !== lon) {
        e.marker.setLatLng([lat, lon]);
        moved = true;
      }
      if (refresh || !e.html) {
        // The same colour as the icon: the active one is orange (or its picked colour) alone, fleet colours in a fleet.
        const color = src.health === "lost" ? "#8a8a8a" : src.sysid === activeId && !many ? activeVehicleColor(src.sysid) : vehicleColor(src.sysid);
        const html = labelHtml(src, s.vehicleLabelFields, color, noLink);
        if (html !== e.html) {
          e.html = html;
          const el = labelEl(e);
          if (el) el.innerHTML = html;
          e.measured = false;
        }
      }
    }
    for (const id of [...entries.keys()]) if (!seen.has(id)) drop(id);

    // Sizes change only with the text; spots with the map or the vehicles.
    let resized = false;
    for (const e of entries.values()) {
      if (e.measured) continue;
      const el = labelEl(e);
      if (!el) continue;
      el.classList.remove("compact");
      e.w = el.offsetWidth;
      e.h = el.offsetHeight;
      const em = el.querySelector("em") as HTMLElement | null;
      e.wc = em ? Math.min(e.w, em.offsetLeft + 4) : e.w;
      e.measured = true;
      e.place = "";
      resized = true;
    }
    if (!(resized || (moved && now - lastPlace > 100))) return;
    lastPlace = now;
    moved = false;
    const boxes: LabelBox[] = [];
    for (const { src, lat, lon, prio } of shown) {
      const e = entries.get(src.sysid)!;
      const p = map.latLngToContainerPoint([lat, lon]);
      boxes.push({ id: src.sysid, x: p.x, y: p.y, w: e.w, h: e.h, wCompact: e.wc, prio, r: Math.round(ICON_R * ICON_SCALE[vehicleIconSize(src.sysid)]) });
    }
    const size = map.getSize();
    const spots = placeLabels(boxes, { w: size.x, h: size.y });
    for (const [id, p] of spots) apply(entries.get(id)!, p);
  };

  return {
    frame,
    /** The active vehicle's label box relative to its icon centre, px, or null when it has none on screen. */
    activeBox: () => entries.get(activeId)?.box ?? null,
    remove: () => {
      map.off("move zoomend resize", onMove);
      for (const id of [...entries.keys()]) drop(id);
    },
  };
}

function labelEl(e: Entry): HTMLElement | null {
  return (e.marker.getElement()?.firstElementChild as HTMLElement | null) ?? null;
}

function apply(e: Entry, p: Placed) {
  e.box = p.hidden ? null : { x: p.dx, y: p.dy, w: p.compact ? e.wc : e.w, h: e.h };
  const key = p.hidden ? "hidden" : `${Math.round(p.dx)},${Math.round(p.dy)},${p.compact}`;
  if (key === e.place) return;
  e.place = key;
  const el = labelEl(e);
  if (!el) return;
  el.style.visibility = p.hidden ? "hidden" : "visible";
  el.classList.toggle("compact", p.compact);
  el.style.transform = `translate(${Math.round(p.dx)}px, ${Math.round(p.dy)}px)`;
}
