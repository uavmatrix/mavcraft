// The map: vehicle, home, trail and mission. Leaflet is driven imperatively so
// telemetry updates never cause React renders.
import { isMobile, isPhone } from "../lib/platform";
import { fmtNum, unitOf } from "../lib/units";
import L from "leaflet";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Box, Check, ChevronDown, Crosshair, Gamepad2, KeyRound, Layers, Map as MapIcon, Maximize, Maximize2, Minimize, Move3d } from "lucide-react";
import { CAMERAS, useMap3d } from "../lib/map3d";
import { inTauri, type MissionItem } from "../lib/core";
import { resolveMap, type ResolvedLayer } from "../lib/maps";
import { CMD, isNavWithPosition } from "../lib/mission";
import { addWaypointAt } from "../lib/planClick";
import { groundElevation, importedSets, mapView, tileBase, useOffline } from "../lib/offline";
import { live, useApp, type VehicleIconStyle } from "../lib/store";
import { addTrafficLayer } from "./trafficLayer";
import { NET_PROVIDERS, isNetSource } from "../lib/traffic";
import { OfflineAreaPanel } from "./OfflineArea";
import { fitFleet, useFleet, useFleetShown } from "../lib/fleet";
import { activeMenu, fleetLayer } from "./fleetLayer";
import { vehicleLabelLayer } from "./vehicleLabelLayer";
import { windLayer } from "./windLayer";
import { isStale, telemetryAge } from "../lib/staleness";
import { ACTIVE_COLOR, activeVehicleColor } from "../lib/fleet";
import { wrap180 } from "../lib/angles";
import { mapToolsLayer } from "./mapToolsLayer";
import { overlayLayer } from "./overlayLayer";
import { uncachedLayer } from "./uncachedLayer";
import { geofenceLayer } from "./geofenceLayer";
import { airspaceLayer } from "./airspaceLayer";
import { groundLayer } from "./groundLayer";
import { formationLayer } from "./formationLayer";
import { proximityLayer } from "./proximityLayer";
import { flightLayer } from "./flightLayer";
import { loiterLayer } from "./loiterLayer";
import { surveyLayer } from "./surveyLayer";
import { landingLayer } from "./landingLayer";
import { fleetMissionLayer } from "./fleetMissionLayer";
import { useMapTools } from "../lib/mapTools";
import { CursorInfo } from "./CursorInfo";
import { fmtCoord } from "../lib/coords";
import { HeadingLegend } from "./HeadingLegend";
import { useBlocker } from "../lib/placement";
import { pxPerMetre, updateLines, linesHtml } from "./headingLines";
import { syncTip } from "./vehicleTip";
import { mapSpot, spotNoteKey } from "../lib/mapSpot";
import i18n from "../i18n";
import { fixedUpright, frameIcon, vehicleIconSvg, type FrameIcon } from "./vehicleIcon";
import { ICON_SCALE, iconPx, type IconSize } from "../lib/iconSize";
import { vehicleIconSize } from "../lib/fleet";

/** Time constant of the marker's easing towards each fix and heading, ms. */
const SMOOTH_MS = 120;
/** A jump bigger than this (degrees of lat + lon, ~100 m) snaps: a replay seek or a new vehicle. */
const SNAP_DEG = 0.001;
/** How far to move towards the target this frame, frame-rate independent. */
function smoothK(dtMs: number) {
  return 1 - Math.exp(-Math.max(0, Math.min(dtMs, 500)) / SMOOTH_MS);
}

/** The active vehicle's marker icon: direction lines plus the frame's icon, rotated by heading. */
function activeIcon(frame: FrameIcon, style: VehicleIconStyle, color = ACTIVE_COLOR, size: IconSize = "m") {
  const px = iconPx(40, size);
  const half = px / 2;
  return L.divIcon({ className: "", html: `${linesHtml(half, half)}<div class="mvx-veh" style="width:${px}px;height:${px}px">${vehicleIconSvg(frame, color, px, style)}</div>`, iconSize: [px, px], iconAnchor: [half, half] });
}

function wpIcon(label: string, selected: boolean, kind: "wp" | "takeoff" | "land") {
  const bg = kind === "takeoff" ? "#16a34a" : kind === "land" ? "#f97316" : "#e040fb";
  const ring = selected ? "box-shadow:0 0 0 3px #fff;" : "box-shadow:0 0 0 2px rgba(0,0,0,.6);";
  return L.divIcon({
    className: "",
    html: `<div style="width:20px;height:20px;border-radius:50%;background:${bg};color:#fff;font:700 10px Inter,sans-serif;display:grid;place-items:center;${ring}">${label}</div>`,
    iconSize: [20, 20],
    iconAnchor: [10, 10],
  });
}

const homeIcon = L.divIcon({
  className: "",
  html: `<div style="width:22px;height:22px;border-radius:5px;background:#0a0a0a;border:2px solid #f97316;color:#f97316;font:800 11px Inter,sans-serif;display:grid;place-items:center">H</div>`,
  iconSize: [22, 22],
  iconAnchor: [11, 11],
});

const LOITER_TO_ALT = 31;
const VTOL_LAND = 85;

/** Loiter radius drawn for a mission row, m (0: not a loiter, or no radius set). */
function loiterRadius(it: MissionItem): number {
  if (it.command === LOITER_TO_ALT) return Math.abs(it.param2);
  if (it.command === 17 || it.command === 18 || it.command === 19) return Math.abs(it.param3);
  return 0;
}

/** Where a plane circling `c` (radius r) leaves on a tangent towards `next`. */
function tangentExit(c: MissionItem, r: number, ccw: boolean, next: MissionItem): [number, number] {
  const k = Math.cos((c.x * Math.PI) / 180);
  const m = 111320;
  const dx = (next.y - c.y) * m * k;
  const dy = (next.x - c.x) * m;
  const d = Math.hypot(dx, dy);
  if (d <= r) return [c.x, c.y];
  // Angle at the centre between the line to `next` and the tangent point.
  const a = Math.acos(r / d) * (ccw ? -1 : 1);
  const ux = dx / d;
  const uy = dy / d;
  const ex = r * (ux * Math.cos(a) - uy * Math.sin(a));
  const ey = r * (ux * Math.sin(a) + uy * Math.cos(a));
  return [c.x + ey / m, c.y + ex / (m * k)];
}

interface Props {
  /** Plan mode: click to add waypoints, drag to move them. */
  editable?: boolean;
  /** This is the map's own window: no pop-out button, a full screen one instead. */
  windowed?: boolean;
  /** Where the 2D/3D chip goes: on the map (default), or nowhere because the
   *  Fly view's top bar holds it ("bar"), or the small map panel's corner ("panel"). */
  view3d?: "map" | "bar" | "panel";
}

// CesiumJS loads only when 3D is switched on.
const Map3D = lazy(() => import("./map3d/Map3D"));

export function FlyMap({ editable = false, windowed = false, view3d = "map" }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const missionLayer = useRef<L.LayerGroup | null>(null);
  const traffic = useRef<ReturnType<typeof addTrafficLayer> | null>(null);
  const [follow, setFollow] = useState(!editable);
  const followRef = useRef(follow);
  followRef.current = follow;
  const { t } = useTranslation();
  const mapKey = useApp((s) => {
    const m = s.settings;
    return JSON.stringify([m.mapProvider, m.mapType, m.mapDark, m.mapTokens, m.mapboxAccount, m.mapboxStyle, m.customTileUrl, m.customTileAttribution]);
  });
  const importedKey = useOffline((s) => JSON.stringify(importedSets(s.sets)));
  const [problem, setProblem] = useState<string | null>(null);
  const [zoom, setZoom] = useState(16);
  const readout = useRef<HTMLDivElement>(null);
  const buttons = useRef<HTMLDivElement>(null);
  useBlocker("mapButtons", buttons);
  const mission = useApp((s) => s.mission);
  const selected = useApp((s) => s.selectedWp);
  const adsbShow = useApp((s) => s.settings.adsbShow);
  const adsbLabels = useApp((s) => s.settings.adsbLabels);
  const adsbSource = useApp((s) => s.settings.adsbSource);

  // Create the map once.
  useEffect(() => {
    const t0 = live.t;
    const start: [number, number] = t0?.has_position ? [t0.lat, t0.lon] : [59.9118, 10.7509];
    // No +/- buttons: scroll, pinch and double-click zoom.
    const map = L.map(el.current!, { zoomControl: false, attributionControl: true, preferCanvas: true }).setView(start, 16);
    mapRef.current = map;
    missionLayer.current = L.layerGroup().addTo(map);
    const st = useApp.getState().settings;
    traffic.current = addTrafficLayer(map, { show: st.adsbShow, labels: st.adsbLabels, selectable: !editable });
    const ghost = L.polyline([], { color: "#f97316", weight: 2, opacity: 0.28, dashArray: "4 5", interactive: false }).addTo(map);
    const trail = L.polyline([], { color: "#f97316", weight: 2, opacity: 0.7 }).addTo(map);
    let lastGhost: [number, number][] = [];
    let lastTrailRev = live.trailRev;
    const vehicle = L.marker(start, {
      icon: activeIcon("arrow", useApp.getState().settings.vehicleIconStyle, ACTIVE_COLOR, vehicleIconSize(0)),
      interactive: !editable,
      keyboard: false,
      zIndexOffset: 1000,
    });
    if (!editable) vehicle.on("contextmenu", activeMenu);
    const fleet = editable ? null : fleetLayer(map, () => setFollow(true));
    const labels = editable ? null : vehicleLabelLayer(map, () => (shown ? vehicle.getLatLng() : null));
    const wind = editable ? null : windLayer(map, () => (shown ? vehicle.getLatLng() : null), () => labels?.activeBox() ?? null);
    const tools = editable ? null : mapToolsLayer(map, (menu) => useMapTools.getState().set({ menu }));
    const overlays = overlayLayer(map, editable);
    const uncached = uncachedLayer(map);
    const geofence = geofenceLayer(map, editable);
    const airspace = airspaceLayer(map);
    const ground = editable ? null : groundLayer(map);
    const formation = editable ? null : formationLayer(map);
    const proximity = editable ? null : proximityLayer(map);
    const flight = editable ? null : flightLayer(map);
    const loiter = editable ? null : loiterLayer(map);
    const survey = editable ? surveyLayer(map) : null;
    const landing = editable ? landingLayer(map) : null;
    const fleetMission = editable ? fleetMissionLayer(map) : null;
    const home = L.marker(start, { icon: homeIcon, interactive: false });
    let shown = false;
    // "est": centred on a last known spot without a fix; "fix": on a real fix.
    let centered: "" | "est" | "fix" = "";
    let lastNote = "";
    let lastTrailLen = 0;
    let lastLat = NaN;
    let lastLon = NaN;
    let lastHdg = NaN;
    let sLat = NaN;
    let sLon = NaN;
    let sHdg = NaN;
    let lastFrame = performance.now();
    let lastIcon = `arrow|${useApp.getState().settings.vehicleIconStyle}|${ACTIVE_COLOR}|${vehicleIconSize(0)}`;
    let raf = 0;
    // Runs every display frame but only touches Leaflet when something changed.
    const step = () => {
      if (live.panTo) {
        // "Centre on map" from the traffic panel.
        map.panTo(live.panTo);
        live.panTo = null;
        setFollow(false);
      }
      if (live.fitTo) {
        // "Show the whole flight" from the flight card.
        if (live.fitTo.length > 1) map.fitBounds(L.latLngBounds(live.fitTo), { paddingTopLeft: [70, 70], paddingBottomRight: [360, 70], maxZoom: 16 });
        live.fitTo = null;
        setFollow(false);
      }
      fleet?.frame();
      tools?.frame();
      loiter?.frame();
      if (live.ghost !== lastGhost) {
        lastGhost = live.ghost;
        ghost.setLatLngs(lastGhost);
        if (lastGhost.length) map.fitBounds(ghost.getBounds(), { padding: [40, 40], animate: false });
      }
      // Cleared with no vehicle (the demo stopped): take the old vehicle off the map.
      if (live.trailRev !== lastTrailRev && !live.t) {
        lastTrailRev = live.trailRev;
        trail.setLatLngs([]);
        lastTrailLen = 0;
        vehicle.remove();
        home.remove();
        shown = false;
        centered = "";
        lastLat = lastLon = lastHdg = sLat = sLon = sHdg = NaN;
      }
      const tel = live.t;
      proximity?.frame(tel);
      // Without a position estimate, the GPS's last known spot or home (marked "No GPS").
      const spot = mapSpot(tel);
      if (!tel || !spot) return;
      const pos: [number, number] = [spot.lat, spot.lon];
      // Ease the marker towards each fix (and its heading below) so GPS and
      // compass noise between telemetry updates don't make it shiver.
      const now = performance.now();
      const k = smoothK(now - lastFrame);
      lastFrame = now;
      if (!Number.isFinite(sLat) || Math.abs(pos[0] - sLat) + Math.abs(pos[1] - sLon) > SNAP_DEG) {
        sLat = pos[0];
        sLon = pos[1];
      } else {
        sLat += (pos[0] - sLat) * k;
        sLon += (pos[1] - sLon) * k;
        if (Math.abs(pos[0] - sLat) + Math.abs(pos[1] - sLon) < 1e-9) {
          sLat = pos[0];
          sLon = pos[1];
        }
      }
      if (sLat !== vehicle.getLatLng().lat || sLon !== vehicle.getLatLng().lng || !shown) vehicle.setLatLng([sLat, sLon]);
      if (pos[0] !== lastLat || pos[1] !== lastLon) {
        lastLat = pos[0];
        lastLon = pos[1];
        if (!shown) {
          vehicle.addTo(map);
          shown = true;
        }
        // Centre once on the first real GPS fix (2D or better), even if the user
        // panned around before it arrived. Without a fix, centre once on the
        // last known spot so the vehicle is in view, and again when the fix comes.
        const live_ = spot.source === "live";
        if (centered !== "fix" && (live_ ? tel.gps_fix >= 2 : centered === "")) {
          centered = live_ ? "fix" : "est";
          // A fleet already in view keeps its whole-fleet framing.
          if (!fleet?.fitted()) {
            map.setView(pos, Math.max(map.getZoom(), 17), { animate: false });
            if (!editable) setFollow(true);
          }
        } else if (followRef.current && centered && !fleet?.followsOther() && !fleet?.fitsAll()) {
          // Follow in steps: only re-centre when the vehicle leaves the middle
          // 60% of the view, so the map isn't nudged on every pixel of movement.
          if (!map.getBounds().pad(-0.2).contains(pos)) map.panTo(pos, { animate: true, duration: 0.4 });
        }
      }
      const app = useApp.getState();
      const icon = frameIcon(tel.class, tel.mav_type, app.profile?.kind.vtol);
      const style = app.settings.vehicleIconStyle;
      // The colour picked in the vehicle's "Name and colour" dialog.
      const color = activeVehicleColor(tel.sysid);
      const size = vehicleIconSize(tel.sysid);
      if (`${icon}|${style}|${color}|${size}` !== lastIcon) {
        // A new element: the heading is set again below.
        lastIcon = `${icon}|${style}|${color}|${size}`;
        vehicle.setIcon(activeIcon(icon, style, color, size));
        trail.setStyle({ color });
        lastHdg = NaN;
      }
      const cfg = app.settings;
      // Smoothed heading, turning the short way through north; a big jump snaps.
      const d = wrap180(tel.heading - sHdg);
      sHdg = !Number.isFinite(sHdg) || Math.abs(d) > 90 ? tel.heading : Math.abs(d) < 0.05 ? tel.heading : sHdg + d * k;
      sHdg = ((sHdg % 360) + 360) % 360;
      updateLines(vehicle.getElement(), { ...tel, heading: sHdg }, cfg, pxPerMetre(map.getZoom(), tel.lat));
      if (!editable) syncTip(vehicle, cfg.hlTooltip, tel);
      // No link: grey the icon at its last known spot, with an amber dot (grey before the first heartbeat).
      const el = vehicle.getElement();
      if (el) {
        const silent = !editable && isStale(tel, live.at, now);
        el.classList.toggle("mvx-nolink", silent);
        el.style.setProperty("--veh-k", String(ICON_SCALE[size]));
        el.classList.toggle("never", silent && !Number.isFinite(telemetryAge(tel, live.at, now)));
        // No position estimate: drawn at the GPS's last known spot (or home), faded with a "No GPS" note.
        const key = editable ? "" : spotNoteKey(spot.source);
        const note = key ? i18n.t(key) : "";
        if (note !== lastNote || el.classList.contains("mvx-nogps") !== !!note) {
          lastNote = note;
          el.classList.toggle("mvx-nogps", !!note);
          if (note) el.dataset.nogps = note;
          else delete el.dataset.nogps;
        }
      }
      const hdg = fixedUpright(icon) ? 0 : Math.round(sHdg * 10) / 10;
      if (hdg !== lastHdg) {
        lastHdg = hdg;
        const inner = (vehicle.getElement()?.querySelector(".mvx-veh") as HTMLElement | null) ?? null;
        if (inner) inner.style.transform = `rotate(${hdg}deg)`;
      }
      if (tel.has_home) {
        const hl = home.getLatLng();
        if (hl.lat !== tel.home_lat || hl.lng !== tel.home_lon) home.setLatLng([tel.home_lat, tel.home_lon]);
        if (!map.hasLayer(home)) home.addTo(map);
      }
      const n = live.trail.length;
      if (live.trailRev !== lastTrailRev) {
        lastTrailRev = live.trailRev;
        trail.setLatLngs(live.trail);
        lastTrailLen = n;
      } else if (n !== lastTrailLen) {
        // Append new points; rebuild only when the trail was cleared or trimmed.
        if (n > lastTrailLen) for (let i = lastTrailLen; i < n; i++) trail.addLatLng(live.trail[i]);
        else trail.setLatLngs(live.trail);
        lastTrailLen = n;
      }
    };
    const frame = () => {
      raf = requestAnimationFrame(frame);
      step();
      // After the marker moved, so the active vehicle's label moves with it.
      labels?.frame();
      wind?.frame();
    };
    raf = requestAnimationFrame(frame);
    map.on("dragstart", () => {
      setFollow(false);
      const f = useFleet.getState();
      if (f.follow !== null || f.fitAll) f.set({ follow: null, fitAll: false });
    });
    if (!editable) {
      const c = () => {
        const p = map.getCenter();
        live.mapCenter = [p.lat, p.lng];
      };
      c();
      map.on("moveend", c);
    }
    // Keep tiles filling the box when the log strip or a panel resizes it.
    const ro = new ResizeObserver(() => map.invalidateSize({ pan: false }));
    ro.observe(el.current!);
    return () => {
      cancelAnimationFrame(raf);
      geofence();
      airspace();
      ground?.();
      formation?.();
      proximity?.remove();
      flight?.();
      loiter?.remove();
      fleet?.remove();
      labels?.remove();
      wind?.remove();
      tools?.remove();
      survey?.();
      landing?.();
      fleetMission?.();
      overlays.remove();
      uncached.remove();
      ro.disconnect();
      traffic.current?.remove();
      traffic.current = null;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => traffic.current?.setOptions({ show: adsbShow, labels: adsbLabels, selectable: !editable }), [adsbShow, adsbLabels, editable]);

  // Credit the internet traffic source while it is on (adsb.fi and ODbL data require it).
  useEffect(() => {
    if (!isNetSource(adsbSource)) return;
    const ctl = mapRef.current?.attributionControl;
    const text = NET_PROVIDERS[adsbSource].attribution;
    ctl?.addAttribution(text);
    return () => void ctl?.removeAttribution(text);
  }, [adsbSource]);

  // Base layer, from the map settings.
  useEffect(() => {
    const map = mapRef.current!;
    const m = resolveMap(useApp.getState().settings, JSON.parse(importedKey));
    setProblem(m.problem);
    map.getContainer().classList.toggle("mvx-map-dark", useApp.getState().settings.mapDark);
    if (!m.base || m.problem) return;
    const dark = m.filterDark ? "mvx-dark-tiles" : "";
    // A coarse copy of the same map underneath: few tiles, loaded fast and
    // usually cached, so zooming or panning shows a blurry map instead of
    // empty edges while the sharp tiles arrive.
    const backdrop = tileLayer(m.base, { maxNativeZoom: Math.min(11, m.base.maxNativeZoom), keepBuffer: 8, zIndex: 0, className: `mvx-backdrop ${dark}` });
    const layer = tileLayer(m.base, {
      attribution: m.attribution,
      zIndex: 1,
      className: dark,
      // Keep more tiles around the view so short pans and zoom-outs are instant.
      keepBuffer: 6,
      updateWhenZooming: false,
    });
    const overlay = m.overlay ? tileLayer(m.overlay, { zIndex: 2, keepBuffer: 6, updateWhenZooming: false }) : null;
    backdrop.addTo(map);
    layer.addTo(map);
    overlay?.addTo(map);
    return () => {
      backdrop.remove();
      layer.remove();
      overlay?.remove();
    };
  }, [mapKey, importedKey]);

  // Cursor position and ground elevation, written straight to the DOM.
  useEffect(() => {
    const map = mapRef.current!;
    let timer = 0;
    let seq = 0;
    const show = (e: L.LeafletMouseEvent) => {
      const el = readout.current;
      if (!el) return;
      const st = useApp.getState().settings;
      // Cursor position is a planning aid: never on the Fly map, and on the
      // Plan map only when the cursor info box (which shows it) is off.
      if (!editable || st.cursorInfo) {
        el.style.display = "none";
        return;
      }
      const { lat, lng } = e.latlng;
      el.style.display = "";
      el.firstElementChild!.textContent = fmtCoord(lat, lng, st.coordFormat);
      clearTimeout(timer);
      const mine = ++seq;
      timer = window.setTimeout(() => {
        void groundElevation(lat, lng).then((h) => {
          if (mine === seq && el.lastElementChild) el.lastElementChild.textContent = h === null ? "" : `${h.toFixed(0)} m`;
        });
      }, 120);
    };
    const hide = () => {
      if (readout.current) readout.current.style.display = "none";
    };
    const onZoom = () => setZoom(map.getZoom());
    const onMove = () => {
      const b = map.getBounds();
      mapView.bounds = { north: b.getNorth(), south: b.getSouth(), east: b.getEast(), west: b.getWest() };
      mapView.zoom = map.getZoom();
    };
    onMove();
    map.on("moveend", onMove);
    map.on("mousemove", show);
    map.on("mouseout", hide);
    map.on("zoomend", onZoom);
    onZoom();
    return () => {
      clearTimeout(timer);
      map.off("mousemove", show);
      map.off("mouseout", hide);
      map.off("zoomend", onZoom);
      map.off("moveend", onMove);
    };
  }, []);

  // Offline sets: outlines while the Map drawer is open, the area being drawn, and "show on map".
  const drawerMap = useApp((s) => s.drawer === "map");
  const sets = useOffline((s) => s.sets);
  const draft = useOffline((s) => s.draft);
  const focus = useOffline((s) => s.focus);
  useEffect(() => {
    if (!drawerMap) return;
    const map = mapRef.current!;
    const g = L.layerGroup(
      sets
        .filter((x) => x.id !== draft?.id)
        .map((x) =>
          L.rectangle(
            [
              [x.bounds.south, x.bounds.west],
              [x.bounds.north, x.bounds.east],
            ],
            { color: "#f97316", weight: 1.5, dashArray: "4 4", fillOpacity: 0.04, interactive: false },
          ).bindTooltip(x.name, { permanent: false }),
        ),
    ).addTo(map);
    return () => {
      g.remove();
    };
  }, [drawerMap, sets, draft?.id]);
  useEffect(() => {
    if (focus) mapRef.current?.fitBounds(boundsOf(focus.bounds), { padding: [40, 40] });
  }, [focus]);
  const drafting = draft !== null;
  useEffect(() => {
    if (!drafting) return;
    const map = mapRef.current!;
    const d0 = useOffline.getState().draft!;
    const rect = L.rectangle(boundsOf(d0.bounds), { color: "#f97316", weight: 2, fillOpacity: 0.12, interactive: false }).addTo(map);
    const handle = (cls: string) =>
      L.marker([0, 0], {
        draggable: true,
        zIndexOffset: 2000,
        icon: L.divIcon({ className: "", html: `<div class="mvx-area-handle ${cls}"></div>`, iconSize: [12, 12], iconAnchor: [6, 6] }),
      }).addTo(map);
    const corners = [handle("nw"), handle("ne"), handle("se"), handle("sw")];
    const mid = handle("mid");
    const place = (b: L.LatLngBounds) => {
      rect.setBounds(b);
      corners[0].setLatLng(b.getNorthWest());
      corners[1].setLatLng(b.getNorthEast());
      corners[2].setLatLng(b.getSouthEast());
      corners[3].setLatLng(b.getSouthWest());
      mid.setLatLng(b.getCenter());
    };
    const commit = (b: L.LatLngBounds) => {
      const st = useOffline.getState();
      if (st.draft) st.set({ draft: { ...st.draft, bounds: { north: b.getNorth(), south: b.getSouth(), east: b.getEast(), west: b.getWest() } } });
    };
    corners.forEach((c, i) =>
      c.on("drag", () => {
        const opposite = corners[(i + 2) % 4].getLatLng();
        const b = L.latLngBounds(c.getLatLng(), opposite);
        place(b);
        commit(b);
      }),
    );
    let start: L.LatLng | null = null;
    let startB: L.LatLngBounds | null = null;
    mid.on("dragstart", () => {
      start = mid.getLatLng();
      startB = rect.getBounds();
    });
    mid.on("drag", () => {
      if (!start || !startB) return;
      const p = mid.getLatLng();
      const dLat = p.lat - start.lat;
      const dLng = p.lng - start.lng;
      const b = L.latLngBounds([startB.getSouth() + dLat, startB.getWest() + dLng], [startB.getNorth() + dLat, startB.getEast() + dLng]);
      rect.setBounds(b);
      corners[0].setLatLng(b.getNorthWest());
      corners[1].setLatLng(b.getNorthEast());
      corners[2].setLatLng(b.getSouthEast());
      corners[3].setLatLng(b.getSouthWest());
      commit(b);
    });
    place(boundsOf(d0.bounds));
    // Leave room for the panel at the top.
    map.fitBounds(boundsOf(d0.bounds), { paddingTopLeft: [60, 300], paddingBottomRight: [60, 60], animate: false });
    // "Use current view" in the panel replaces the bounds from outside.
    const unsub = useOffline.subscribe((st, prev) => {
      if (st.draft && prev.draft && st.draft.viewRev !== prev.draft.viewRev) place(boundsOf(st.draft.bounds));
    });
    return () => {
      unsub();
      rect.remove();
      corners.forEach((c) => c.remove());
      mid.remove();
    };
  }, [drafting]);

  // Click to add waypoints in plan mode.
  useEffect(() => {
    const map = mapRef.current!;
    if (!editable) return;
    const onClick = (e: L.LeafletMouseEvent) => void addWaypointAt(e.latlng.lat, e.latlng.lng);
    map.on("click", onClick);
    el.current!.style.cursor = "crosshair";
    return () => {
      map.off("click", onClick);
    };
  }, [editable]);

  // Mission overlay
  useEffect(() => {
    const layer = missionLayer.current!;
    layer.clearLayers();
    // The path, split where a loiter is left on its tangent: the leg into a
    // loiter ends at its centre, the next one starts where the plane leaves it.
    const segs: [number, number][][] = [[]];
    let pts = segs[0];
    const home = mission[0];
    if (home && home.x !== 0) pts.push([home.x, home.y]);
    let pendingExit: { c: MissionItem; r: number; ccw: boolean } | null = null;
    mission.forEach((it: MissionItem, i: number) => {
      if (i === 0 || !isNavWithPosition(it)) return;
      const ll: [number, number] = [it.x, it.y];
      if (pendingExit) {
        const e = tangentExit(pendingExit.c, pendingExit.r, pendingExit.ccw, it);
        pts = [e];
        segs.push(pts);
        pendingExit = null;
      }
      pts.push(ll);
      const r = loiterRadius(it);
      if (r > 0) {
        layer.addLayer(L.circle(ll, { radius: r, color: "#e040fb", weight: 1.5, opacity: 0.8, dashArray: "5 4", fill: false, interactive: false }));
        if (it.command === LOITER_TO_ALT) pendingExit = { c: it, r, ccw: it.param2 < 0 };
      }
      const kind = it.command === CMD.NAV_TAKEOFF ? "takeoff" : it.command === CMD.NAV_LAND || it.command === VTOL_LAND ? "land" : "wp";
      const m = L.marker(ll, { icon: wpIcon(String(i), selected === i, kind), draggable: editable, zIndexOffset: 500 });
      m.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        useApp.getState().set({ selectedWp: i });
      });
      m.on("dragend", () => {
        const p = m.getLatLng();
        const s = useApp.getState();
        const items = s.mission.map((x, j) => (j === i ? { ...x, x: p.lat, y: p.lng } : x));
        s.set({ mission: items, missionDirty: true, selectedWp: i });
      });
      m.bindTooltip(`${i} · ${fmtNum("alt", it.z, 0)} ${unitOf("alt")}`, { direction: "top", offset: [0, -10] });
      layer.addLayer(m);
    });
    for (const seg of segs) if (seg.length > 1) layer.addLayer(L.polyline(seg, { color: "#e040fb", weight: 2.5, dashArray: editable ? undefined : "6 4", interactive: false }));
  }, [mission, selected, editable]);

  // A phone shows the 2D map only: 3D needs the camera bar, Layers and tilt controls the small screen has no room for.
  const in3d = useMap3d((p) => (editable ? p.plan : p.fly)) && !isPhone;
  return (
    <div className={`absolute inset-0 ${in3d ? "mvx-3d-on" : ""}`}>
      {/* The map runs on under the right-edge rail, so the tabs float over it instead of a dark strip. */}
      <div ref={el} className={`fly-map absolute start-0 top-0 bottom-0 ${windowed ? "end-0" : "-end-(--rail-w)"}`} />
      {in3d && (
        <Suspense fallback={<div className="absolute inset-0 z-[450] grid place-items-center bg-bg text-sm text-muted">{t("map3d.loading")}</div>}>
          <Map3D editable={editable} />
        </Suspense>
      )}
      {/* A phone keeps the map clear: no 2D/3D switch or heading legend. The main Fly map's chip lives in FlyView's top bar. */}
      {!isPhone && view3d !== "bar" && <View3DBar editable={editable} windowed={windowed} panel={view3d === "panel"} />}
      {editable && <CursorInfo mapRef={mapRef} />}
      {problem && (
        <button className="btn absolute start-1/2 -translate-x-1/2 top-3 z-500 shadow-lg" onClick={() => useApp.getState().set({ drawer: "map" })}>
          <KeyRound size={13} className="text-warn" />
          {t(problem)}
        </button>
      )}
      {draft && <OfflineAreaPanel zoom={zoom} viewBounds={() => mapRef.current?.getBounds() ?? null} />}
      <div ref={readout} style={{ display: "none" }} className="absolute end-[46px] bottom-[28px] z-500 h-[30px] px-2 rounded-md bg-panel/90 border border-line flex items-center gap-2 text-[11px] num pointer-events-none">
        <span className="text-muted" />
        <b className="text-fg font-semibold" />
      </div>
      {!in3d && !isMobile && <HeadingLegend />}
      {windowed && <FullscreenButton />}
      {/* Map buttons, bottom right, stacked upwards. Floating cards keep clear of them. */}
      <div ref={buttons} className={`absolute end-2.5 bottom-[28px] z-500 flex flex-col-reverse gap-1.5 ${in3d ? "hidden" : ""}`}>
        <button
          className={`btn w-[30px] h-[30px] p-0 ${follow ? "text-primary" : ""}`}
          title={t("map.follow")}
          onClick={() => {
            setFollow(true);
            useFleet.getState().set({ follow: null, fitAll: false });
            const tel = live.t;
            if (tel?.has_position) mapRef.current?.panTo([tel.lat, tel.lon]);
          }}
        >
          <Crosshair size={15} />
        </button>
        {!editable && !windowed && <VirtualSticksToggle />}
        {!editable && <FitFleetButton />}
      </div>
    </div>
  );
}

/**
 * The 2D/3D switch, and in 3D the camera modes (Fly) and the Layers button,
 * folded into one small chip ("3D · Follow") that opens a menu.
 * Fly: the main map's chip sits in the top bar beside + Gadget (FlyView);
 * the map's own window and the small map panel keep theirs top right. Plan: top left.
 */
export function View3DBar({ editable = false, windowed = false, inline = false, panel = false }: { editable?: boolean; windowed?: boolean; inline?: boolean; panel?: boolean }) {
  const { t } = useTranslation();
  const on = useMap3d((p) => (editable ? p.plan : p.fly));
  const camera = useMap3d((p) => p.camera);
  const exaggeration = useMap3d((p) => p.exaggeration);
  const buildings = useMap3d((p) => p.buildings);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useBlocker(editable ? "view3dPlan" : "view3d", box);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const set = (v: boolean) => useMap3d.getState().set(editable ? { plan: v } : { fly: v });
  const pos = inline ? "relative" : `absolute ${editable ? "start-2.5 top-2.5" : windowed ? "end-[48px] top-2.5" : panel ? "end-2.5 top-2.5" : "end-2.5 top-[46px]"} z-640`;
  // The menu opens towards the middle of the map.
  const menuSide = editable ? "start-0" : "end-0";
  const label = on ? (editable ? "3D" : `3D · ${t(`map3d.camera.${camera}`)}`) : "2D";
  return (
    <div ref={box} className={`${pos} flex items-center gap-1.5`} dir="ltr">
      <button
        className={`btn h-7 px-2 text-xs shadow-[0_4px_14px_rgba(0,0,0,.35)] ${on ? "text-primary" : ""}`}
        title={t("map3d.switchTitle")}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen(!open)}
        data-testid="view3d-chip"
      >
        {on ? <Box size={13} /> : <MapIcon size={13} />}
        <span className="text-fg">{label}</span>
        <ChevronDown size={12} className={`text-muted transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {on && editable && (
        <span className="h-7 px-2 rounded-md bg-panel/85 border border-line text-[11px] text-muted flex items-center gap-1.5">
          <Move3d size={12} /> {t("map3d.dragHint")}
        </span>
      )}
      {open && (
        <div role="menu" className={`absolute ${menuSide} top-full mt-1.5 w-[260px] panel p-1.5 text-[12.5px] flex flex-col gap-1`}>
          <div className="seg h-7 w-full">
            <button data-on={!on} onClick={() => set(false)} className="flex-1 px-2.5">
              2D
            </button>
            <button data-on={on} onClick={() => set(true)} className="flex-1 px-2.5 flex items-center justify-center gap-1">
              <Box size={12} /> 3D
            </button>
          </div>
          {on && !editable && (
            <>
              <div className="px-1.5 pt-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("map3d.cameraTitle")}</div>
              {CAMERAS.map((c) => (
                <button
                  key={c}
                  role="menuitemradio"
                  aria-checked={camera === c}
                  className={`w-full flex flex-col items-start px-2 py-1 rounded text-start hover:bg-raised ${camera === c ? "bg-raised" : ""}`}
                  onClick={() => {
                    useMap3d.getState().set({ camera: c });
                    setOpen(false);
                  }}
                >
                  <span className={`flex items-center gap-1.5 ${camera === c ? "text-primary font-semibold" : ""}`}>
                    <Check size={12} className={camera === c ? "" : "invisible"} />
                    {t(`map3d.camera.${c}`)}
                  </span>
                  <span className="ps-[18px] text-[11px] text-muted leading-tight">{t(`map3d.cameraHelp.${c}`)}</span>
                </button>
              ))}
            </>
          )}
          {on && (
            <button
              className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-start hover:bg-raised border-t border-line mt-0.5"
              title={t("map3d.layersTitle")}
              onClick={() => {
                setOpen(false);
                useApp.getState().set({ drawer: "map" });
              }}
            >
              <Layers size={13} className="shrink-0" />
              <span className="flex flex-col leading-tight">
                {t("map3d.layers")}
                {/* What the 3D view draws: terrain height and buildings (used to float over the map). */}
                <span className="text-[11px] text-muted num">{t("map3d.chip", { x: exaggeration.toFixed(1), b: t(`map3d.buildingsShort.${buildings}`) })}</span>
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Top right of the map window: full screen on or off (F and Esc do the same). */
function FullscreenButton() {
  const { t } = useTranslation();
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!inTauri) return;
    let stop = () => {};
    let gone = false;
    void (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const w = getCurrentWindow();
      const check = async () => setFull(await w.isFullscreen().catch(() => false));
      void check();
      const un = await w.onResized(() => void check());
      if (gone) un();
      else stop = un;
    })();
    return () => {
      gone = true;
      stop();
    };
  }, []);
  const title = t(full ? "map.window.exitFullscreen" : "map.window.fullscreen");
  return (
    <button className="btn absolute end-2.5 top-2.5 z-500 w-[30px] h-[30px] p-0" title={title} aria-label={title} onClick={() => void toggleWindowFullscreen()}>
      {full ? <Minimize size={14} /> : <Maximize size={14} />}
    </button>
  );
}

/** Full screen on or off for this window. */
export async function toggleWindowFullscreen(on?: boolean) {
  if (!inTauri) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  await w.setFullscreen(on ?? !(await w.isFullscreen())).catch(() => {});
}

/** With a fleet: show every vehicle, and keep them in view as they move. */
function FitFleetButton() {
  const { t } = useTranslation();
  const shown = useFleetShown();
  const on = useFleet((f) => f.fitAll && f.follow === null);
  if (!shown) return null;
  return (
    <button
      className={`btn w-[30px] h-[30px] p-0 ${on ? "text-primary" : ""}`}
      title={t("fleet.fitAll")}
      onClick={fitFleet}
    >
      <Maximize2 size={14} />
    </button>
  );
}

/** Show or hide the on-screen joystick. */
function VirtualSticksToggle() {
  const { t } = useTranslation();
  const on = useApp((s) => s.settings.virtualSticks);
  const setSettings = useApp((s) => s.setSettings);
  return (
    <button
      className={`btn w-[30px] h-[30px] p-0 ${on ? "text-primary" : ""}`}
      title={t(on ? "vjoy.hide" : "vjoy.show")}
      onClick={() => setSettings({ virtualSticks: !on })}
    >
      <Gamepad2 size={15} />
    </button>
  );
}

function boundsOf(b: { north: number; south: number; east: number; west: number }): L.LatLngBounds {
  return L.latLngBounds([b.south, b.west], [b.north, b.east]);
}

/** A tile layer served by the app's tile store (or straight from the server outside the app). */
function tileLayer(l: ResolvedLayer, opts: L.TileLayerOptions): L.TileLayer {
  const url = inTauri ? `${tileBase}${l.key}/{z}/{x}/{y}` : l.url.replace("{zoom}", "{z}");
  const big = l.tileSize === 512;
  return L.tileLayer(url, {
    maxZoom: 20,
    tileSize: l.tileSize,
    zoomOffset: big ? -1 : 0,
    maxNativeZoom: l.maxNativeZoom,
    minNativeZoom: Math.max(l.minNativeZoom, big ? 1 : 0),
    crossOrigin: true,
    ...opts,
  });
}
