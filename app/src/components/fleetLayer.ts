// The fleet on the map: every other vehicle as a coloured icon,
// its trail, and the selection ring. Driven from the map's animation loop and
// only touches Leaflet when something changed.
import L from "leaflet";
import type { FleetVehicle } from "../lib/core";
import { fleetLive, makeActive, select, useFleet, vehicleColor } from "../lib/fleet";
import { live, useApp } from "../lib/store";
import { linesHtml, pxPerMetre, updateLines } from "./headingLines";
import { syncTip } from "./vehicleTip";
import { syncTrail } from "../lib/trailLine";
import { mapSpot, spotNoteKey } from "../lib/mapSpot";
import i18n from "../i18n";
import { unwrapDeg } from "../lib/angles";
import { fixedUpright, frameIcon, vehicleIconSvg } from "./vehicleIcon";
import { ICON_SCALE, iconPx } from "../lib/iconSize";
import { vehicleIconSize } from "../lib/fleet";


interface Entry {
  marker: L.Marker;
  trail: L.Polyline;
  key: string;
  trailLen: number;
}

/** Attach the fleet layer; returns `frame` (call every animation frame) and `remove`. */
export function fleetLayer(map: L.Map, followActive: () => void, restore?: { fitted: boolean }, opts: { still?: boolean } = {}) {
  // The Plan map shows the fleet but never moves its view: following and framing are the Fly map's.
  const still = !!opts.still;
  const group = L.layerGroup().addTo(map);
  const entries = new Map<number, Entry>();
  let rev = -1;
  let selKey = "";
  let cfgKey = "";
  let meta: unknown = null;
  // Restored (the Fly map came back from another page): already following
  // whatever the fleet follows, so the map isn't moved to it again.
  let follow: number | null = restore ? useFleet.getState().follow : null;
  let fitted = restore?.fitted ?? false;
  // The first move after a restore catches up at once instead of gliding.
  let snap = !!restore;
  let lastFit = 0;
  // A pan is caught by FlyMap's dragstart; zooming by hand ends "fit all" here.
  const byHand = () => {
    if (!still && useFleet.getState().fitAll) useFleet.getState().set({ fitAll: false });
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
  // The active vehicle's selection ring, once there is a fleet (labels are in vehicleLabelLayer).
  const activeRing = L.marker([0, 0], { interactive: false, keyboard: false, icon: L.divIcon({ className: "", html: "", iconSize: [0, 0] }) });

  const build = (v: FleetVehicle, selected: boolean) => {
    const color = vehicleColor(v.sysid);
    const px = iconPx(34, vehicleIconSize(v.sysid));
    const half = px / 2;
    const ring = selected ? `<div class="mvx-sel" style="border-color:${color};--ring:${iconPx(44, vehicleIconSize(v.sysid))}px"></div>` : "";
    return L.divIcon({
      className: "mvx-fleet",
      html: `${linesHtml(half, half)}${ring}<div class="mvx-arrow" style="width:${px}px;height:${px}px">${vehicleIconSvg(frameIcon(v.class, v.mav_type, v.vtol), color, px, useApp.getState().settings.vehicleIconStyle)}</div>`,
      iconSize: [px, px],
      iconAnchor: [half, half],
    });
  };

  const frame = () => {
    const f = useFleet.getState();
    const sel = `${f.selection.join(",")}|${f.fitAll}`;
    if (!still && f.follow !== follow) {
      follow = f.follow;
      const v = fleetLive.vehicles.find((x) => x.sysid === follow);
      if (v?.has_position) map.setView([v.lat, v.lon], Math.max(map.getZoom(), 16), { animate: true });
    }
    // The ring rides with the active vehicle's own (faster) telemetry.
    const tel = live.t;
    const ts = mapSpot(tel);
    if (ts && group.hasLayer(activeRing)) {
      const ll = activeRing.getLatLng();
      if (ll.lat !== ts.lat || ll.lng !== ts.lon) activeRing.setLatLng([ts.lat, ts.lon]);
    }
    const cfg = useApp.getState().settings;
    const cfgNow = `${cfg.hlFleet}|${cfg.hlTurn}|${cfg.hlTooltip}|${cfg.hlHeading}|${cfg.hlNav}|${cfg.hlTarget}|${cfg.hlCog}|${cfg.hlLength}|${cfg.vehicleIconStyle}|${cfg.vehicleIconSize}|${map.getZoom()}`;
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
    if (still) {
      // No framing.
    } else if (!fitted && placed.length >= 2) {
      fitted = true;
      map.fitBounds(L.latLngBounds(placed.map((v) => [v.lat, v.lon] as [number, number])), { padding: [120, 120], maxZoom: 19, animate: false });
    } else if (f.fitAll && follow === null && placed.length >= 2) {
      keepAllInView(placed);
    }
    const seen = new Set<number>();
    for (const v of list) {
      // Without a position estimate: the GPS's last known spot or home, marked "No GPS".
      const spot = mapSpot(v);
      if (!spot) continue;
      const selected = f.selection.includes(v.sysid);
      if (v.active) {
        // The map's own marker draws the active vehicle; add its selection ring.
        if (fleet) {
          const size = vehicleIconSize(v.sysid);
          const px = iconPx(40, size);
          const html = `<div class="mvx-fleet-anchor${selected ? " mvx-fleet-active-sel" : ""}" style="width:${px}px;height:${px}px;--ring:${iconPx(44, size)}px"></div>`;
          activeRing.setIcon(L.divIcon({ className: "", html, iconSize: [px, px], iconAnchor: [px / 2, px / 2] }));
          if (!group.hasLayer(activeRing)) activeRing.setLatLng([spot.lat, spot.lon]);
          if (!group.hasLayer(activeRing)) group.addLayer(activeRing);
        }
        continue;
      }
      seen.add(v.sysid);
      const key = `${vehicleColor(v.sysid)}|${selected}|${frameIcon(v.class, v.mav_type, v.vtol)}|${cfg.vehicleIconStyle}|${vehicleIconSize(v.sysid)}`;
      let e = entries.get(v.sysid);
      if (!e) {
        const marker = L.marker([spot.lat, spot.lon], { icon: build(v, selected), zIndexOffset: 800, keyboard: false });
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
      e.marker.setLatLng([spot.lat, spot.lon]);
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
      // No link: greyed at its last known spot with an amber dot, like the active vehicle; no direction lines.
      const silent = v.health !== "ok";
      el?.classList.toggle("mvx-nolink", silent);
      el?.style.setProperty("--veh-k", String(ICON_SCALE[vehicleIconSize(v.sysid)]));
      const noteKey = spotNoteKey(spot.source);
      el?.classList.toggle("mvx-nogps", !!noteKey);
      if (el && noteKey) el.dataset.nogps = i18n.t(noteKey);
      updateLines(el, lines && !silent ? v : null, cfg, pxPerMetre(map.getZoom(), v.lat));
      syncTip(e.marker, cfg.hlTooltip, v);
      const tr = fleetLive.trails[v.sysid] ?? [];
      if (tr.length !== e.trailLen) e.trailLen = syncTrail(e.trail, tr, e.trailLen, L.latLng);
      if (!still && follow === v.sysid && !map.getBounds().pad(-0.2).contains([spot.lat, spot.lon])) map.panTo([spot.lat, spot.lon], snap ? { animate: false } : { animate: true, duration: 0.4 });
    }
    snap = false;
    if (!fleet && group.hasLayer(activeRing)) group.removeLayer(activeRing);
    for (const [sysid, e] of entries) {
      if (seen.has(sysid)) continue;
      group.removeLayer(e.marker);
      group.removeLayer(e.trail);
      entries.delete(sysid);
    }
    // Following the active vehicle again once it is the one followed.
    if (!still && follow !== null && list.find((x) => x.sysid === follow)?.active) {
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
      map.fitBounds(bounds, snap ? { ...opts, animate: false } : { ...opts, animate: true, duration: 0.5 });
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

/** The active vehicle's marker on the main map: right-click opens its menu. */
/** A click on the active vehicle's marker picks it like any other (again: show the whole fleet; Shift/Ctrl: add). */
export function activeClick(e: L.LeafletMouseEvent) {
  const sysid = live.t?.sysid;
  if (!sysid || useFleet.getState().vehicles.length < 2) return;
  L.DomEvent.stop(e);
  const o = e.originalEvent;
  select(sysid, o.shiftKey || o.ctrlKey || o.metaKey);
}

export function activeMenu(e: L.LeafletMouseEvent) {
  L.DomEvent.stop(e);
  const sysid = live.t?.sysid;
  if (sysid) useFleet.getState().set({ menu: { x: e.originalEvent.clientX, y: e.originalEvent.clientY, sysid } });
}
