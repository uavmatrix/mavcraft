// The fleet on the map: every other vehicle as a coloured arrow with a label,
// its trail, and the selection ring. Driven from the map's animation loop and
// only touches Leaflet when something changed.
import L from "leaflet";
import i18n from "../i18n";
import type { FleetVehicle } from "../lib/core";
import { activeVehicleColor, fleetLive, hasVehicleName, makeActive, select, useFleet, vehicleColor, vehicleName } from "../lib/fleet";
import { live, useApp } from "../lib/store";
import { linesHtml, pxPerMetre, updateLines } from "./headingLines";
import { syncTip } from "./vehicleTip";
import { unwrapDeg } from "../lib/angles";
import { fixedUpright, frameIcon, vehicleIconSvg } from "./vehicleIcon";


interface Entry {
  marker: L.Marker;
  trail: L.Polyline;
  key: string;
  trailLen: number;
}

function label(v: FleetVehicle) {
  const t = i18n.t.bind(i18n);
  if (v.health === "lost") return `${vehicleName(v.sysid)} · ${t("fleet.lostFor", { s: Math.round(v.age_ms / 1000) })}`;
  const alt = v.airborne ? ` · ${v.alt_rel.toFixed(0)} m` : "";
  return `${vehicleName(v.sysid)}${alt}`;
}

/** Attach the fleet layer; returns `frame` (call every animation frame) and `remove`. */
export function fleetLayer(map: L.Map, followActive: () => void) {
  const group = L.layerGroup().addTo(map);
  const entries = new Map<number, Entry>();
  let rev = -1;
  let selKey = "";
  let cfgKey = "";
  let meta: unknown = null;
  let follow: number | null = null;
  let fitted = false;
  let lastFit = 0;
  // A pan is caught by FlyMap's dragstart; zooming by hand ends "fit all" here.
  const byHand = () => {
    if (useFleet.getState().fitAll) useFleet.getState().set({ fitAll: false });
  };
  const box = map.getContainer();
  const onClick = (e: MouseEvent) => (e.target as HTMLElement).closest?.(".leaflet-control-zoom") && byHand();
  const onTouch = (e: TouchEvent) => e.touches.length > 1 && byHand();
  const onKey = (e: KeyboardEvent) => ["+", "-", "=", "_"].includes(e.key) && byHand();
  box.addEventListener("wheel", byHand, { passive: true });
  box.addEventListener("dblclick", byHand);
  box.addEventListener("click", onClick);
  box.addEventListener("touchstart", onTouch, { passive: true });
  box.addEventListener("keydown", onKey);
  // A label under the active vehicle too, once there is a fleet.
  const activeLabel = L.marker([0, 0], { interactive: false, keyboard: false, icon: L.divIcon({ className: "", html: "", iconSize: [0, 0] }) });

  const build = (v: FleetVehicle, selected: boolean) => {
    const color = v.health === "lost" ? "#8a8a8a" : vehicleColor(v.sysid);
    const ring = selected ? `<div class="mvx-sel" style="border-color:${color}"></div>` : "";
    return L.divIcon({
      className: "mvx-fleet",
      html: `${linesHtml(17, 17)}${ring}<div class="mvx-arrow" style="opacity:${v.health === "lost" ? 0.55 : 1}">${vehicleIconSvg(frameIcon(v.class, v.mav_type, v.vtol), color, 34, useApp.getState().settings.vehicleIconStyle)}</div><div class="mvx-label"><i style="background:${color}"></i><span></span></div>`,
      iconSize: [34, 34],
      iconAnchor: [17, 17],
    });
  };

  const frame = () => {
    const f = useFleet.getState();
    const sel = `${f.selection.join(",")}|${f.fitAll}`;
    if (f.follow !== follow) {
      follow = f.follow;
      const v = fleetLive.vehicles.find((x) => x.sysid === follow);
      if (v?.has_position) map.setView([v.lat, v.lon], Math.max(map.getZoom(), 16), { animate: true });
    }
    // The label rides with the active vehicle's own (faster) telemetry.
    const tel = live.t;
    if (tel?.has_position && group.hasLayer(activeLabel)) {
      const ll = activeLabel.getLatLng();
      if (ll.lat !== tel.lat || ll.lng !== tel.lon) activeLabel.setLatLng([tel.lat, tel.lon]);
    }
    const cfg = useApp.getState().settings;
    const cfgNow = `${cfg.hlFleet}|${cfg.hlTurn}|${cfg.hlTooltip}|${cfg.hlHeading}|${cfg.hlNav}|${cfg.hlTarget}|${cfg.hlCog}|${cfg.hlLength}|${cfg.vehicleIconStyle}|${map.getZoom()}`;
    // A new name or colour from the vehicle menu applies at once.
    if (fleetLive.rev === rev && sel === selKey && cfgNow === cfgKey && cfg.vehicleMeta === meta) return;
    meta = cfg.vehicleMeta;
    rev = fleetLive.rev;
    selKey = sel;
    cfgKey = cfgNow;
    const list = fleetLive.vehicles;
    const fleet = list.length >= 2;
    // Show the whole fleet once when it first appears.
    const placed = list.filter((v) => v.has_position);
    if (!fitted && placed.length >= 2) {
      fitted = true;
      map.fitBounds(L.latLngBounds(placed.map((v) => [v.lat, v.lon] as [number, number])), { padding: [120, 120], maxZoom: 19, animate: false });
    } else if (f.fitAll && follow === null && placed.length >= 2) {
      keepAllInView(placed);
    }
    const seen = new Set<number>();
    for (const v of list) {
      if (!v.has_position) continue;
      const selected = f.selection.includes(v.sysid);
      if (v.active) {
        // The map's own marker draws the active vehicle; add its label and ring
        // (with one vehicle too, once it has been given a name).
        if (fleet || hasVehicleName(v.sysid)) {
          const html = `<div class="mvx-fleet-anchor${selected ? " mvx-fleet-active-sel" : ""}"><div class="mvx-label mvx-label-active"><i style="background:${fleet ? vehicleColor(v.sysid) : activeVehicleColor(v.sysid)}"></i><span>${escape(label(v))}</span></div></div>`;
          activeLabel.setIcon(L.divIcon({ className: "", html, iconSize: [40, 40], iconAnchor: [20, 20] }));
          if (!group.hasLayer(activeLabel)) activeLabel.setLatLng([v.lat, v.lon]);
          if (!group.hasLayer(activeLabel)) group.addLayer(activeLabel);
        }
        continue;
      }
      seen.add(v.sysid);
      const key = `${vehicleColor(v.sysid)}|${selected}|${v.health === "lost"}|${frameIcon(v.class, v.mav_type, v.vtol)}|${cfg.vehicleIconStyle}`;
      let e = entries.get(v.sysid);
      if (!e) {
        const marker = L.marker([v.lat, v.lon], { icon: build(v, selected), zIndexOffset: 800, keyboard: false });
        marker.on("click", (ev) => select(v.sysid, ev.originalEvent.shiftKey || ev.originalEvent.ctrlKey || ev.originalEvent.metaKey));
        marker.on("dblclick", (ev) => {
          L.DomEvent.stop(ev);
          void makeActive(v.sysid);
        });
        marker.on("contextmenu", (ev) => {
          L.DomEvent.stop(ev);
          useFleet.getState().set({ menu: { x: ev.originalEvent.clientX, y: ev.originalEvent.clientY, sysid: v.sysid } });
        });
        const trail = L.polyline([], { color: vehicleColor(v.sysid), weight: 1.6, opacity: 0.5, interactive: false });
        group.addLayer(trail);
        group.addLayer(marker);
        e = { marker, trail, key, trailLen: 0 };
        entries.set(v.sysid, e);
      } else if (e.key !== key) {
        e.marker.setIcon(build(v, selected));
        e.trail.setStyle({ color: vehicleColor(v.sysid) });
        e.key = key;
      }
      e.marker.setLatLng([v.lat, v.lon]);
      const el = e.marker.getElement();
      const arrowEl = el?.querySelector(".mvx-arrow") as HTMLElement | null;
      if (arrowEl) {
        // The arrow has a CSS transition: keep the angle continuous so it turns
        // the short way through north instead of spinning a full circle.
        const prev = Number(arrowEl.dataset.rot);
        const hdg = fixedUpright(frameIcon(v.class, v.mav_type, v.vtol)) ? 0 : v.heading;
        const rot = Number.isFinite(prev) ? unwrapDeg(prev, hdg) : hdg;
        if (rot !== prev) {
          arrowEl.dataset.rot = String(rot);
          arrowEl.style.transform = `rotate(${rot}deg)`;
        }
      }
      // Direction lines: on every vehicle, only the selected ones, or none.
      const lines = cfg.hlFleet === "all" || (cfg.hlFleet === "selected" && selected);
      updateLines(el, lines && v.health !== "lost" ? v : null, cfg, pxPerMetre(map.getZoom(), v.lat));
      syncTip(e.marker, cfg.hlTooltip, v);
      const span = el?.querySelector(".mvx-label span");
      if (span) span.textContent = label(v);
      const tr = fleetLive.trails[v.sysid] ?? [];
      if (tr.length !== e.trailLen) {
        if (tr.length > e.trailLen && e.trailLen > 0) for (let i = e.trailLen; i < tr.length; i++) e.trail.addLatLng(tr[i]);
        else e.trail.setLatLngs(tr);
        e.trailLen = tr.length;
      }
      if (follow === v.sysid && !map.getBounds().pad(-0.2).contains([v.lat, v.lon])) map.panTo([v.lat, v.lon], { animate: true, duration: 0.4 });
    }
    const named = list.some((v) => v.active && v.has_position && hasVehicleName(v.sysid));
    if (!fleet && !named && group.hasLayer(activeLabel)) group.removeLayer(activeLabel);
    for (const [sysid, e] of entries) {
      if (seen.has(sysid)) continue;
      group.removeLayer(e.marker);
      group.removeLayer(e.trail);
      entries.delete(sysid);
    }
    // Following the active vehicle again once it is the one followed.
    if (follow !== null && list.find((x) => x.sysid === follow)?.active) {
      useFleet.getState().set({ follow: null });
      followActive();
    }
  };

  /**
   * Keep every vehicle inside the free part of the map (the floating panels sit
   * on the left): zoom out when one leaves it, and back in when they gather.
   */
  const keepAllInView = (placed: FleetVehicle[]) => {
    const now = performance.now();
    if (now - lastFit < 700) return; // let the last move finish
    const size = map.getSize();
    const left = Math.min(460, size.x * 0.35);
    const pad = { tl: L.point(left, 50), br: L.point(50, 110) };
    const pts = placed.map((v) => [v.lat, v.lon] as [number, number]);
    const tel = live.t;
    if (tel?.has_position) pts.push([tel.lat, tel.lon]);
    const inside = pts.every((p) => {
      const c = map.latLngToContainerPoint(p);
      return c.x >= pad.tl.x && c.y >= pad.tl.y && c.x <= size.x - pad.br.x && c.y <= size.y - pad.br.y;
    });
    const bounds = L.latLngBounds(pts);
    const opts = { paddingTopLeft: pad.tl, paddingBottomRight: pad.br, maxZoom: 18 };
    const best = map.getBoundsZoom(bounds, false, pad.tl.add(pad.br));
    if (!inside || best >= map.getZoom() + 2) {
      lastFit = now;
      map.fitBounds(bounds, { ...opts, animate: true, duration: 0.5 });
    }
  };

  return {
    frame,
    /** True while the map keeps the whole fleet in view. */
    fitsAll: () => useFleet.getState().fitAll && useFleet.getState().follow === null && fleetLive.vehicles.filter((v) => v.has_position).length >= 2,
    /** True once the whole fleet has been framed. */
    fitted: () => fitted,
    /** True while the map follows another vehicle than the active one. */
    followsOther: () => useFleet.getState().follow !== null,
    remove: () => {
      group.remove();
      box.removeEventListener("wheel", byHand);
      box.removeEventListener("dblclick", byHand);
      box.removeEventListener("click", onClick);
      box.removeEventListener("touchstart", onTouch);
      box.removeEventListener("keydown", onKey);
    },
  };
}

function escape(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/** The active vehicle's marker on the main map: right-click opens its menu. */
export function activeMenu(e: L.LeafletMouseEvent) {
  L.DomEvent.stop(e);
  const sysid = live.t?.sysid;
  if (sysid) useFleet.getState().set({ menu: { x: e.originalEvent.clientX, y: e.originalEvent.clientY, sysid } });
}
