import { centresOn, fitPadding, framed, lastArea, planInView, save2d, saved2d, saveOnClose, setArea, viewKey } from "../lib/flyMapView";
import { limitZoom } from "./mapZoomLimit";
// The map: vehicle, home, trail and mission. Leaflet is driven imperatively so
// telemetry updates never cause React renders.
import { isMobile, isPhone } from "../lib/platform";
import { fmtNum, unitOf } from "../lib/units";
import L from "leaflet";
import { guardCanvas } from "../lib/canvasGuard";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Crosshair, Gamepad2, KeyRound, Maximize, Maximize2, Minimize } from "lucide-react";
import { useMap3d, view3d } from "../lib/map3d";
import { inTauri, type MissionItem } from "../lib/core";
import { resolveMap, type ResolvedLayer } from "../lib/maps";
import { isNavWithPosition, isRoutePoint, jumpLegs, loiterRadius, returnLeg } from "../lib/mission";
import { addWaypointAt } from "../lib/planClick";
import { groundElevation, importedSets, mapView, tileBase, tiles as tilesApi, useOffline } from "../lib/offline";
import { trailLayer } from "./trailLayer";
import { live, useApp, type VehicleIconStyle } from "../lib/store";
import { lowSamples, obstacles, useLowLegs } from "../lib/clearance";
import { isUnder } from "../lib/routePieces";
import { insertOnLeg } from "../lib/missionEdit";
import { routeVertices, useProfilePrefs } from "../lib/terrainProfile";
import { withRoom } from "../lib/withRoom";
import { ROUTE_COLOR, WP_BOX, wpKind, wpSvg, type WpKind } from "../lib/wpLook";
import { addTrafficLayer } from "./trafficLayer";
import { NET_PROVIDERS, activeNetProvider } from "../lib/traffic";
import { OfflineAreaPanel } from "./OfflineArea";
import { fitFleet, fleetLive, useFleet, useFleetShown } from "../lib/fleet";
import { backdropOf, warmKey, warmTilesFor, type WarmTile } from "../lib/tileWarm";
import { activeClick, activeMenu, fleetLayer } from "./fleetLayer";
import { vehicleLabelLayer } from "./vehicleLabelLayer";
import { noGpsNoteBox, windLayer } from "./windLayer";
import { isStale, telemetryAge } from "../lib/staleness";
import { ACTIVE_COLOR, activeVehicleColor } from "../lib/fleet";
import { wrap180 } from "../lib/angles";
import { mapToolsLayer } from "./mapToolsLayer";
import { overlayLayer } from "./overlayLayer";
import { uncachedLayer } from "./uncachedLayer";
import { geofenceLayer } from "./geofenceLayer";
import { airspaceLayer } from "./airspaceLayer";
import { weatherLayer } from "./weatherLayer";
import { pluginMapLayer } from "./pluginMapLayer";
import { groundLayer } from "./groundLayer";
import { formationLayer } from "./formationLayer";
import { proximityLayer } from "./proximityLayer";
import { flightLayer } from "./flightLayer";
import { loiterLayer } from "./loiterLayer";
import { simLayer } from "./simLayer";
import { surveyLayer } from "./surveyLayer";
import { drawLayer } from "./drawLayer";
import { mapMoved, openPoint, planMap } from "../lib/planMap";
import { landingLayer } from "./landingLayer";
import { deliveryLayer } from "./deliveryLayer";
import { deliveryMarkerHtml } from "./deliveryMarker";
import { blockAt, deliveryBlocks, moveDelivery } from "../lib/delivery";
import { editDeliveryAt, editedBlockStart, useDelivery } from "../lib/deliveryState";
import { previewLayer } from "./previewLayer";
import { fleetMissionLayer } from "./fleetMissionLayer";
import { useMapTools } from "../lib/mapTools";
import { CursorInfo } from "./CursorInfo";
import { fmtCoord } from "../lib/coords";
import { HeadingLegend } from "./HeadingLegend";
import { WeatherBar } from "./WeatherBar";
import { useWeatherPrefs } from "../lib/weather";
import { useBlocker } from "../lib/placement";
import { pxPerMetre, updateLines, linesHtml } from "./headingLines";
import { syncTip } from "./vehicleTip";
import { useVehicleHomeKey, withVehicleHome } from "../lib/homeItem";
import { useReturnTo } from "../lib/returnTo";
import { homeSpot, mapSpot, spotNoteKey } from "../lib/mapSpot";
import { newTileHealth, noteTile } from "../lib/tileHealth";
import { TilesFailing } from "./TilesFailing";
import i18n from "../i18n";
import { fixedUpright, frameIcon, vehicleIconSvg, type FrameIcon } from "./vehicleIcon";
import { ICON_SCALE, iconPx, type IconSize } from "../lib/iconSize";
import { vehicleIconSize } from "../lib/fleet";
import { isolate } from "../lib/bidi";

// A redraw that reaches a canvas renderer after its map was removed must not throw (lib/canvasGuard.ts).
guardCanvas(L.Canvas.prototype);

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

/** Where the Plan map marks the route too low or inside the ground. */
const LOW_PANE = "mvx-low";

function planWpIcon(label: string, selected: boolean, kind: WpKind) {
  return L.divIcon({ className: "mvx-wp", html: wpSvg(label, "ahead", selected, kind), iconSize: [WP_BOX, WP_BOX], iconAnchor: [WP_BOX / 2, WP_BOX / 2] });
}

/** A waypoint on the Fly map: a solid dot, small beside the drone. */
function flyWpIcon(label: string, selected: boolean, kind: WpKind) {
  const bg = kind === "takeoff" ? "#16a34a" : kind === "land" ? "#f97316" : kind === "look" ? "#52525b" : ROUTE_COLOR;
  const ring = selected ? "box-shadow:0 0 0 3px #fff;" : "box-shadow:0 0 0 2px rgba(0,0,0,.6);";
  // Three and four digits stay inside it.
  const font = label.length > 3 ? 7.5 : label.length > 2 ? 9 : 10;
  return L.divIcon({
    className: "",
    html: `<div style="width:20px;height:20px;border-radius:50%;background:${bg};color:#fff;font:700 ${font}px Inter,sans-serif;display:grid;place-items:center;${ring}">${label}</div>`,
    iconSize: [20, 20],
    iconAnchor: [10, 10],
  });
}

/** Up to this many pins are all shown, however close. */
const ALL_PINS = 60;

/** Px between the pins shown of a longer plan. */
const PIN_ROOM = 34;

/** Puts the waypoints' pins on the map: all of a short plan's, and of a long one those in view that have room. */
function showPins(map: L.Map, layer: L.LayerGroup, pins: { seq: number; ll: [number, number]; make: () => L.Marker }[], selected: number | null): () => void {
  if (pins.length <= ALL_PINS) {
    for (const p of pins) layer.addLayer(p.make());
    return () => {};
  }
  // The picked one always shows, then the ends of the plan.
  const last = pins.length - 1;
  const rank = (p: (typeof pins)[number], i: number) => (p.seq === selected ? 0 : i === 0 || i === last ? 1 : 2);
  const order = pins.map((p, i) => ({ p, rank: rank(p, i) })).sort((a, b) => a.rank - b.rank);
  const shown = new Map<number, L.Marker>();
  const place = () => {
    const view = map.getBounds().pad(0.1);
    const near = order.filter(({ p }) => view.contains(p.ll));
    const keep = new Set(withRoom(near.map(({ p }) => map.latLngToContainerPoint(p.ll)), PIN_ROOM).map((i) => near[i].p));
    for (const p of pins) {
      const m = shown.get(p.seq);
      if (keep.has(p) === !!m) continue;
      if (m) {
        // Not the one being dragged.
        if ((m.dragging as unknown as { moved?: () => boolean } | undefined)?.moved?.()) continue;
        layer.removeLayer(m);
        shown.delete(p.seq);
      } else {
        const add = p.make();
        shown.set(p.seq, add);
        layer.addLayer(add);
      }
    }
  };
  place();
  map.on("moveend resize", place);
  return () => void map.off("moveend resize", place);
}

/** On the middle of a leg in Plan: drag it to put a waypoint there. */
const legDot = L.divIcon({
  className: "mvx-leg-dot",
  html: `<div style="width:10px;height:10px;margin:7px;border-radius:50%;background:#fff;opacity:.92;box-shadow:0 0 0 1.5px rgba(0,0,0,.55)"></div>`,
  iconSize: [24, 24],
  iconAnchor: [12, 12],
});
/** Longer plans (surveys) would drown in dots. */
const MAX_LEG_DOTS = 40;

const flyHomeIcon = L.divIcon({
  className: "",
  html: `<div style="width:22px;height:22px;border-radius:5px;background:#0a0a0a;border:2px solid #f97316;color:#f97316;font:800 11px Inter,sans-serif;display:grid;place-items:center">H</div>`,
  iconSize: [22, 22],
  iconAnchor: [11, 11],
});

const planHomeIcon = L.divIcon({
  className: "",
  html: `<div style="width:24px;height:24px;border-radius:50%;background:#fff;color:#111214;font:800 13px Inter,sans-serif;display:grid;place-items:center;box-shadow:0 1px 5px rgba(0,0,0,.6)">H</div>`,
  iconSize: [24, 24],
  iconAnchor: [12, 12],
});

// The EKF origin: a crosshair, apart from home's H. Drawn only where it isn't
// on top of home (which it usually is: both come from the first GPS fix).
const originIcon = L.divIcon({
  className: "",
  html: `<div class="mvx-origin" style="width:18px;height:18px;position:relative;color:#e5e7eb"><svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="9" cy="9" r="5.5" fill="rgba(10,10,10,.75)"/><path d="M9 0v5M9 13v5M0 9h5M13 9h5"/><circle cx="9" cy="9" r="1.6" fill="#f97316" stroke="none"/></svg></div>`,
  iconSize: [18, 18],
  iconAnchor: [9, 9],
});
/** Closer than this to home, the origin hides under home's marker. */
const ORIGIN_UNDER_HOME_M = 3;

/** Metres between two nearby points (flat-earth; fine for a few km). */
function distM(lat1: number, lon1: number, lat2: number, lon2: number) {
  const k = 111_320;
  const dy = (lat2 - lat1) * k;
  const dx = (lon2 - lon1) * k * Math.cos((lat1 * Math.PI) / 180);
  return Math.sqrt(dx * dx + dy * dy);
}

const LOITER_TO_ALT = 31;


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
}

// CesiumJS loads only when 3D is switched on.
const Map3D = lazy(() => import("./map3d/Map3D"));

export function FlyMap({ editable = false, windowed = false }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const missionLayer = useRef<L.LayerGroup | null>(null);
  const traffic = useRef<ReturnType<typeof addTrafficLayer> | null>(null);
  const weatherRef = useRef<ReturnType<typeof weatherLayer> | null>(null);
  // Coming back from another page: the Fly map as it was left, but over the
  // area last looked at on the Plan map (unless it follows the vehicle, then
  // only at that zoom). The Plan map opens over the area the Fly map showed.
  // Areas from either page, 2D or 3D: lib/flyMapView.ts.
  const [restore] = useState(() => {
    if (editable) return null;
    const r = saved2d(viewKey(windowed));
    const a = lastArea(viewKey(windowed));
    if (!r || !a) return r;
    // A first fix seen on the other map counts as centred here too, so it doesn't pull this map off the area.
    const rank = { "": 0, est: 1, fix: 2 } as const;
    const centered = rank[a.centered] > rank[r.centered] ? a.centered : r.centered;
    return { ...r, center: r.follow ? r.center : a.center, zoom: a.zoom, centered };
  });
  // Opening the page for the first time: over the area last looked at, if any.
  const [area] = useState(() => (restore ? null : lastArea(viewKey(windowed))));
  const [follow, setFollow] = useState(restore ? restore.follow : !editable);
  const followRef = useRef(follow);
  followRef.current = follow;
  const { t } = useTranslation();
  const mapKey = useApp((s) => {
    const m = s.settings;
    return JSON.stringify([m.mapProvider, m.mapType, m.mapDark, m.mapTokens, m.mapboxAccount, m.mapboxStyle, m.customTileUrl, m.customTileAttribution]);
  });
  const importedKey = useOffline((s) => JSON.stringify(importedSets(s.sets)));
  const [problem, setProblem] = useState<string | null>(null);
  const [tilesFailing, setTilesFailing] = useState(false);
  const [zoom, setZoom] = useState(restore?.zoom ?? area?.zoom ?? 16);
  const readout = useRef<HTMLDivElement>(null);
  const buttons = useRef<HTMLDivElement>(null);
  useBlocker("mapButtons", buttons);
  const mission = useApp((s) => s.mission);
  const selected = useApp((s) => s.selectedWp);
  // The delivery open in its card: the card's own marker stands in for it on this map.
  const editingDelivery = useDelivery((s) => (s.delivery ? s.block : null));
  const adsbShow = useApp((s) => s.settings.adsbShow);
  const adsbLabels = useApp((s) => s.settings.adsbLabels);

  // Create the map once.
  useEffect(() => {
    const t0 = live.t;
    const start: [number, number] = t0?.has_position ? [t0.lat, t0.lon] : [59.9118, 10.7509];
    // No +/- buttons: scroll, pinch and double-click zoom.
    // Dragged on past the date line, the map comes back to the world the vehicle and the plan are on.
    const map = L.map(el.current!, { zoomControl: false, attributionControl: true, preferCanvas: true, worldCopyJump: true });
    limitZoom(map);
    map.setView(restore?.center ?? area?.center ?? start, Math.max(restore?.zoom ?? area?.zoom ?? 16, map.getMinZoom()), { animate: false });
    mapRef.current = map;
    missionLayer.current = L.layerGroup().addTo(map);
    const st = useApp.getState().settings;
    traffic.current = addTrafficLayer(map, { show: st.adsbShow, labels: st.adsbLabels, selectable: !editable });
    // Back from another page during a replay: draw its whole-flight track at once (lastGhost below skips the refit).
    const ghost = L.polyline(restore ? live.ghost : [], { color: "#f97316", weight: 2, opacity: 0.28, dashArray: "4 5", interactive: false }).addTo(map);
    const trail = trailLayer(map, { color: "#f97316", weight: 2, opacity: 0.7, interactive: false });
    // A ghost track already framed before the user left is drawn above but not framed again.
    let lastGhost: [number, number][] = restore ? live.ghost : [];
    let lastTrailRev = live.trailRev;
    const vehicle = L.marker(start, {
      icon: activeIcon("arrow", useApp.getState().settings.vehicleIconStyle, ACTIVE_COLOR, vehicleIconSize(0)),
      interactive: !editable,
      keyboard: false,
      zIndexOffset: 1000,
    });
    if (!editable) vehicle.on("contextmenu", activeMenu).on("click", activeClick);
    // Plan shows the other vehicles too, without moving the view.
    const fleet = fleetLayer(map, () => setFollow(true), restore ? { fitted: restore.fleetFitted } : area ? { fitted: framed(area) } : undefined, { still: editable });
    const labels = editable ? null : vehicleLabelLayer(map, () => (shown ? vehicle.getLatLng() : null));
    const wind = editable ? null : windLayer(map, () => (shown ? vehicle.getLatLng() : null), () => [labels?.activeBox() ?? null, noGpsNoteBox(vehicle.getElement())]);
    // Plan too: the same right-click menu, measuring and points of interest as Fly.
    const tools = mapToolsLayer(map, (menu) => useMapTools.getState().set({ menu }));
    // Before the layers that take clicks: what is being drawn gets them first.
    const draw = editable ? drawLayer(map) : null;
    const pin2d = (seq: number) => {
      const it = useApp.getState().mission[seq];
      return it && isRoutePoint(it) && (it.x !== 0 || it.y !== 0) ? map.latLngToContainerPoint([it.x, it.y]) : null;
    };
    if (editable) {
      planMap.flat = pin2d;
      map.on("move zoomend resize", mapMoved);
    }
    const overlays = overlayLayer(map, editable);
    const uncached = uncachedLayer(map);
    const geofence = geofenceLayer(map, editable);
    const airspace = airspaceLayer(map);
    const weather = weatherLayer(map);
    weatherRef.current = weather;
    const pluginLayers = pluginMapLayer(map, !editable);
    const ground = editable ? null : groundLayer(map);
    const formation = editable ? null : formationLayer(map);
    const proximity = editable ? null : proximityLayer(map);
    const flight = editable ? null : flightLayer(map);
    const loiter = editable ? null : loiterLayer(map);
    const simHomePin = editable ? null : simLayer(map);
    const survey = editable ? surveyLayer(map) : null;
    const landing = editable ? landingLayer(map) : null;
    const delivery = editable ? deliveryLayer(map) : null;
    const preview = previewLayer(map);
    const fleetMission = editable ? fleetMissionLayer(map) : null;
    const home = L.marker(start, { icon: editable ? planHomeIcon : flyHomeIcon, interactive: false });
    const origin = L.marker(start, { icon: originIcon, interactive: true, keyboard: false });
    let originAlt = NaN;
    let shown = false;
    // "est": centred on a last known spot without a fix; "fix": on a real fix.
    let centered: "" | "est" | "fix" = restore?.centered ?? area?.centered ?? "";
    // After a restore, a follow that has to catch up with a vehicle that moved
    // while the map was away jumps there instead of gliding.
    let snapFollow = !!restore;
    let lastNote = "";
    let lastLat = NaN;
    let lastLon = NaN;
    let lastHdg = NaN;
    let sLat = NaN;
    let sLon = NaN;
    let sHdg = NaN;
    let lastFrame = performance.now();
    let lastIcon = `arrow|${useApp.getState().settings.vehicleIconStyle}|${ACTIVE_COLOR}|${vehicleIconSize(0)}`;
    let raf = 0;
    // The view goes somewhere else on purpose: stop following any vehicle or the fleet.
    const letGo = () => {
      setFollow(false);
      const f = useFleet.getState();
      if (!editable && (f.follow !== null || f.fitAll)) f.set({ follow: null, fitAll: false });
    };
    const is3d = () => !isPhone && (editable ? useMap3d.getState().plan : useMap3d.getState().fly);
    // Runs every display frame but only touches Leaflet when something changed.
    const step = () => {
      if (live.panTo) {
        // "Centre on map" from the traffic panel, or a Plan finding.
        const [lat, lon] = live.panTo;
        live.panTo = null;
        letGo();
        map.panTo([lat, lon]);
        for (const f of view3d.focus) f(lat, lon);
      }
      // Waits for the 3D map while that is on its way: both go there.
      if (live.fitTo && !(is3d() && !view3d.fit.size)) {
        // "Show the whole flight" from the flight card, an offline area, or a plan just opened.
        const pts = live.fitTo;
        live.fitTo = null;
        letGo();
        if (pts.length > 1) {
          // Fly: clear of the flight card on the right. Plan: of the tools on the left and the hint above.
          const room = editable ? padded(map, [120, 110], [90, 60]) : padded(map, [70, 70], [360, 70]);
          map.fitBounds(L.latLngBounds(pts), { ...room, maxZoom: editable ? 18 : 16 });
          for (const f of view3d.fit) f(pts.map(([lat, lon]) => ({ lat, lon })));
        }
      }
      fleet?.frame();
      tools.frame();
      loiter?.frame();
      if (live.ghost !== lastGhost) {
        lastGhost = live.ghost;
        ghost.setLatLngs(lastGhost);
        if (lastGhost.length) map.fitBounds(ghost.getBounds(), { padding: [40, 40], animate: false });
      }
      // Cleared with no vehicle (the demo stopped, the last vehicle's link
      // closed): take the old vehicle off the map. An open link with no
      // vehicle still sends empty telemetry, so live.t alone can't tell.
      if (live.trailRev !== lastTrailRev && (!live.t || !useApp.getState().vehicleSeen)) {
        lastTrailRev = live.trailRev;
        trail.reset([]);
        vehicle.remove();
        home.remove();
        origin.remove();
        shown = false;
        centered = "";
        lastLat = lastLon = lastHdg = sLat = sLon = sHdg = NaN;
      }
      const tel = live.t;
      proximity?.frame(tel);
      // Without a position estimate, the GPS's last known spot or home (marked "No GPS").
      // Home: the vehicle's, or on Plan the plan's own (shown with no drone too).
      const hs = homeSpot(tel, editable ? useApp.getState().mission[0] : null);
      if (hs) {
        const hl = home.getLatLng();
        if (hl.lat !== hs.lat || hl.lng !== hs.lon) home.setLatLng([hs.lat, hs.lon]);
        if (!map.hasLayer(home)) home.addTo(map);
      } else if (map.hasLayer(home)) home.remove();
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
      // The first fix can come after the position, which then stays the same while the vehicle stands still.
      const go = centresOn(centered, spot.source === "live", tel.gps_fix);
      if (go || pos[0] !== lastLat || pos[1] !== lastLon) {
        lastLat = pos[0];
        lastLon = pos[1];
        if (!shown) {
          vehicle.addTo(map);
          shown = true;
        }
        // Centre once on the first real GPS fix (2D or better), even if the user
        // panned around before it arrived. Without a fix, centre once on the
        // last known spot so the vehicle is in view, and again when the fix comes.
        if (go) {
          centered = go;
          // A fleet already in view keeps its whole-fleet framing, and Plan the points being worked on.
          if (!fleet?.fitted() && !(editable && planInView(useApp.getState().mission, map.getBounds()))) {
            map.setView(pos, Math.max(map.getZoom(), 17), { animate: false });
            if (!editable) setFollow(true);
          }
        } else if (followRef.current && centered && !fleet?.followsOther() && !fleet?.fitsAll()) {
          // Follow in steps: only re-centre when the vehicle leaves the middle
          // 60% of the view, so the map isn't nudged on every pixel of movement.
          if (!map.getBounds().pad(-0.2).contains(pos)) map.panTo(pos, snapFollow ? { animate: false } : { animate: true, duration: 0.4 });
        }
        snapFollow = false;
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
      const showOrigin = !editable && tel.has_origin && (!tel.has_home || distM(tel.home_lat, tel.home_lon, tel.origin_lat, tel.origin_lon) > ORIGIN_UNDER_HOME_M);
      if (showOrigin) {
        const ol = origin.getLatLng();
        if (ol.lat !== tel.origin_lat || ol.lng !== tel.origin_lon) origin.setLatLng([tel.origin_lat, tel.origin_lon]);
        const alt = Math.round(tel.origin_alt);
        if (alt !== originAlt) {
          originAlt = alt;
          origin.unbindTooltip().bindTooltip(i18n.t("map.ekfOriginTip", { alt }), { direction: "top", offset: [0, -8] });
        }
        if (!map.hasLayer(origin)) origin.addTo(map);
      } else if (map.hasLayer(origin)) origin.remove();
      if (live.trailRev !== lastTrailRev) {
        lastTrailRev = live.trailRev;
        trail.reset(live.trail);
      } else {
        // Append new points in one go; rebuild only when the trail was cleared or trimmed.
        trail.sync(live.trail);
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
    map.on("dragstart", letGo);
    let offShown = () => {};
    {
      const c = () => {
        const p = map.getCenter();
        if (!editable) live.mapCenter = [p.lat, p.lng];
        // In 3D the Leaflet map is hidden and stale: the 3D view publishes the Plan centre then.
        else if (!useMap3d.getState().plan || isPhone) live.planCenter = [p.lat, p.lng];
        // The area for the other page's map to open over, while this map is the one shown.
        const m3 = useMap3d.getState();
        if (!isPhone && (editable ? m3.plan : m3.fly)) return;
        const b = map.getBounds();
        mapView.bounds = { north: b.getNorth(), south: b.getSouth(), east: b.getEast(), west: b.getWest() };
        mapView.zoom = map.getZoom();
        setArea(viewKey(windowed), { center: [p.lat, p.lng], zoom: map.getZoom(), centered });
      };
      c();
      map.on("moveend", c);
      // Back from 3D the Leaflet view shows again without moving: publish it, as the area now on screen.
      offShown = useMap3d.subscribe((m3, prev) => {
        if ((editable ? prev.plan && !m3.plan : prev.fly && !m3.fly) && !isPhone) c();
      });
    }
    // Keep tiles filling the box when the log strip or a panel resizes it.
    const ro = new ResizeObserver(() => map.invalidateSize({ pan: false }));
    ro.observe(el.current!);
    const saveView = () => {
      const c = map.getCenter();
      save2d(viewKey(windowed), { center: [c.lat, c.lng], zoom: map.getZoom(), follow: followRef.current, centered, fleetFitted: fleet?.fitted() ?? false });
    };
    // The map window closing ends its page without this cleanup running.
    const stopSaving = editable || !windowed ? null : saveOnClose(saveView);
    return () => {
      cancelAnimationFrame(raf);
      stopSaving?.();
      offShown();
      if (!editable) saveView();
      geofence();
      airspace();
      weather.remove();
      weatherRef.current = null;
      pluginLayers();
      ground?.();
      formation?.();
      proximity?.remove();
      flight?.();
      loiter?.remove();
      simHomePin?.remove();
      fleet?.remove();
      labels?.remove();
      wind?.remove();
      tools.remove();
      draw?.();
      if (planMap.flat === pin2d) planMap.flat = null;
      survey?.();
      landing?.();
      delivery?.();
      preview();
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
  // When the picked one refused us, the core's fallback is credited instead.
  const netActive = useApp((s) => activeNetProvider(s.settings.adsbSource, s.net));
  useEffect(() => {
    if (!netActive) return;
    const ctl = mapRef.current?.attributionControl;
    const text = NET_PROVIDERS[netActive].attribution;
    ctl?.addAttribution(text);
    return () => void ctl?.removeAttribution(text);
  }, [netActive]);

  // Credit OGN (ODbL) and Open-Meteo (CC BY 4.0) while their data is on the map.
  const ognOn = useApp((s) => s.settings.ognOn);
  const windOn = useWeatherPrefs((p) => p.wind);
  useEffect(() => {
    const ctl = mapRef.current?.attributionControl;
    const texts = [ognOn && '<a href="https://www.glidernet.org/">OGN</a> (ODbL)', windOn && '<a href="https://open-meteo.com/">Open-Meteo</a>'].filter((x): x is string => !!x);
    texts.forEach((x) => ctl?.addAttribution(x));
    return () => texts.forEach((x) => ctl?.removeAttribution(x));
  }, [ognOn, windOn]);

  // Base layer, from the map settings.
  useEffect(() => {
    const map = mapRef.current!;
    const m = resolveMap(useApp.getState().settings, JSON.parse(importedKey));
    setProblem(m.problem);
    setTilesFailing(false);
    map.getContainer().classList.toggle("mvx-map-dark", useApp.getState().settings.mapDark);
    if (!m.base || m.problem) return;
    const dark = m.filterDark ? "mvx-dark-tiles" : "";
    // A coarse copy of the same map underneath: few tiles, loaded fast and
    // usually cached, so zooming or panning shows a blurry map instead of
    // empty edges while the sharp tiles arrive.
    const backdrop = tileLayer(backdropOf(m.base), { keepBuffer: 8, zIndex: 0, className: `mvx-backdrop ${dark}` });
    const layer = tileLayer(m.base, {
      attribution: m.attribution,
      zIndex: 1,
      className: dark,
      // Keep more tiles around the view so short pans and zoom-outs are instant.
      keepBuffer: 6,
      updateWhenZooming: false,
    });
    const overlay = m.overlay ? tileLayer(m.overlay, { zIndex: 2, keepBuffer: 6, updateWhenZooming: false }) : null;
    // The base map's tiles are counted: when none load, the map says so (as the 3D map does).
    const health = newTileHealth();
    // Off once another map replaces this one: its late tiles don't count.
    let counting = true;
    layer.on("tileload", () => counting && setTilesFailing(noteTile(health, true)));
    layer.on("tileerror", () => counting && setTilesFailing(noteTile(health, false)));
    backdrop.addTo(map);
    layer.addTo(map);
    overlay?.addTo(map);
    // Fetch the map around every other vehicle ahead (low priority, only
    // tiles not stored yet), so clicking one far away shows its map at once.
    const layers = { base: m.base, overlay: m.overlay };
    // Per vehicle: what was warmed and when. Asked again after a minute, in
    // case that pass ran while offline (tiles already stored cost nothing).
    const warmed = new Map<number, { key: string; at: number }>();
    const warm = () => {
      if (document.hidden) return;
      const view = map.getBounds();
      const size = map.getSize();
      const zoom = map.getZoom();
      const tiles: WarmTile[] = [];
      for (const v of fleetLive.vehicles) {
        if (!v.has_position || view.contains([v.lat, v.lon])) continue;
        const key = warmKey(layers, v.lat, v.lon, zoom);
        // The rest on the next round.
        const last = warmed.get(v.sysid);
        const now = performance.now();
        if ((last?.key === key && now - last.at < 60_000) || tiles.length >= 300) continue;
        warmed.set(v.sysid, { key, at: now });
        tiles.push(...warmTilesFor(layers, v.lat, v.lon, zoom, size.x, size.y));
      }
      if (tiles.length) void tilesApi.warm(tiles).catch(() => {});
    };
    const warmTimer = inTauri ? window.setInterval(warm, 3000) : 0;
    return () => {
      counting = false;
      clearInterval(warmTimer);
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
          if (mine === seq && el.lastElementChild) el.lastElementChild.textContent = h === null ? "" : isolate(`${h.toFixed(0)} m`);
        });
      }, 120);
    };
    const hide = () => {
      if (readout.current) readout.current.style.display = "none";
    };
    const onZoom = () => setZoom(map.getZoom());
    map.on("mousemove", show);
    map.on("mouseout", hide);
    map.on("zoomend", onZoom);
    onZoom();
    return () => {
      clearTimeout(timer);
      map.off("mousemove", show);
      map.off("mouseout", hide);
      map.off("zoomend", onZoom);
    };
  }, []);

  // Offline sets: outlines while the Map drawer is open, the area being drawn.
  const drawerMap = useApp((s) => s.drawer === "map");
  const sets = useOffline((s) => s.sets);
  const draft = useOffline((s) => s.draft);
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
  const drafting = draft !== null;
  useEffect(() => {
    if (!drafting) return;
    const map = mapRef.current!;
    // Following would pan the area and its handles out of view.
    setFollow(false);
    if (!editable && (useFleet.getState().follow !== null || useFleet.getState().fitAll)) useFleet.getState().set({ follow: null, fitAll: false });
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
    corners.forEach((c, i) => {
      // The corner that stays put, from where the drag began: dragged across it, the
      // handles trade places, so asking them on the way would lose it.
      let fixed: L.LatLng | null = null;
      c.on("dragstart", () => (fixed = corners[(i + 2) % 4].getLatLng()));
      c.on("drag", () => {
        if (!fixed) return;
        const at = c.getLatLng();
        const b = L.latLngBounds(at, fixed);
        rect.setBounds(b);
        // The dragged handle keeps under the pointer; the others take the other corners.
        const [r, k] = [corners[(i + 1) % 4], corners[(i + 3) % 4]];
        corners[(i + 2) % 4].setLatLng(fixed);
        const sameLat = i % 2 === 0; // nw and se share their latitude with the next corner
        r.setLatLng(sameLat ? [at.lat, fixed.lng] : [fixed.lat, at.lng]);
        k.setLatLng(sameLat ? [fixed.lat, at.lng] : [at.lat, fixed.lng]);
        mid.setLatLng(b.getCenter());
        commit(b);
      });
      // Each handle back at its own corner (its cursor shows which way it goes).
      c.on("dragend", () => place(rect.getBounds()));
    });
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
    map.fitBounds(boundsOf(d0.bounds), { ...padded(map, [60, 300], [60, 60]), animate: false });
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
    const onClick = (e: L.LeafletMouseEvent) => {
      // Fixing a measure or picking a camera point (mapToolsLayer): not a new waypoint.
      if ((e.originalEvent as MouseEvent & { mvxTool?: boolean }).mvxTool) return;
      void addWaypointAt(e.latlng.lat, e.latlng.lng);
    };
    map.on("click", onClick);
    el.current!.style.cursor = "crosshair";
    return () => {
      map.off("click", onClick);
    };
  }, [editable]);

  // Plan: legs that go into the ground (red) or come closer than the minimum
  // clearance (amber), as the 3D Plan map draws them; the dot is the closest point.
  const lowLegs = useLowLegs((s) => s.legs);
  const checked = useLowLegs((s) => s.profile);
  useEffect(() => {
    if (!editable || (!lowLegs.length && !checked)) return;
    const map = mapRef.current!;
    // In a pane over the route: that is drawn anew when a point is picked, and would else cover the red.
    if (!map.getPane(LOW_PANE)) map.createPane(LOW_PANE).style.cssText = "z-index:410;pointer-events:none";
    const g = L.layerGroup().addTo(map);
    // Home as the check took it: the vehicle's, when the plan has none of its own.
    const rows = withVehicleHome(mission);
    const at = (seq: number): [number, number] | null => {
      const it = rows[seq];
      return it && (it.x !== 0 || it.y !== 0) ? [it.x, it.y] : null;
    };
    // Only the stretch that is too low, when the profile it was found on is at hand.
    const { tops, mission: checkedFor } = useLowLegs.getState();
    const profile = checked;
    const low = profile && checkedFor === mission ? lowSamples(profile, tops, useProfilePrefs.getState().minClearance) : null;
    /** The samples `on` marks, as lines: each from the sample before, so a single one still shows. */
    const runs = (on: (i: number) => boolean) => {
      const out: [number, number][][] = [];
      let run: [number, number][] = [];
      profile!.samples.forEach((s, i) => {
        if (on(i)) {
          if (!run.length && i > 0) run.push([profile!.samples[i - 1].lat, profile!.samples[i - 1].lon]);
          run.push([s.lat, s.lon]);
        } else if (run.length) {
          out.push(run);
          run = [];
        }
      });
      if (run.length) out.push(run);
      return out;
    };
    // A landing or the climb out inside the ground is no low leg to fix, but red all the same.
    if (low && profile) {
      const { h } = obstacles(profile, tops);
      for (const pts of runs((i) => !low[i] && isUnder(profile, h, low, i))) g.addLayer(L.polyline(pts, { color: "#ef4444", weight: 5, interactive: false, pane: LOW_PANE }));
    }
    // All of one colour is one line in pieces: a big survey can have a thousand legs that are too low.
    const hits = new Map(lowLegs.filter((l) => !l.jump).map((l) => [l.seq, l.clearance < 0]));
    for (const hit of [true, false]) {
      let line: [number, number][][] = [];
      if (low && profile) line = runs((i) => low[i] && hits.get(profile.vertices[profile.samples[i].to].seq) === hit);
      for (const l of lowLegs) {
        if (low && !l.jump) continue;
        const [a, b] = [at(l.fromSeq), l.end ? ([l.end.lat, l.end.lon] as [number, number]) : at(l.seq)];
        if (a && b && l.clearance < 0 === hit) line.push([a, b]);
      }
      if (line.length) g.addLayer(L.polyline(line, { color: hit ? "#ef4444" : "#facc15", weight: 5, interactive: false, pane: LOW_PANE }));
    }
    for (const l of lowLegs) {
      // With many of them (a whole survey) the rings would only be noise.
      if (lowLegs.length <= 12) g.addLayer(L.circleMarker([l.lat, l.lon], { radius: 9, color: "#fff", weight: 2.5, fill: false, interactive: false, pane: LOW_PANE }));
    }
    return () => void g.remove();
  }, [editable, lowLegs, checked, mission]);

  // Mission overlay
  const vehicleHome = useVehicleHomeKey();
  const backTo = useReturnTo();
  useEffect(() => {
    const layer = missionLayer.current!;
    layer.clearLayers();
    // The path, split where a loiter is left on its tangent: the leg into a
    // loiter ends at its centre, the next one starts where the plane leaves it.
    const segs: [number, number][][] = [[]];
    let pts = segs[0];
    // From the vehicle's home when the plan has none: the route the stats count and 3D draws.
    const route = withVehicleHome(mission);
    const home = route[0];
    if (home && home.x !== 0) pts.push([home.x, home.y]);
    let pendingExit: { c: MissionItem; r: number; ccw: boolean } | null = null;
    // Deliveries: one package marker each instead of their rows' pins.
    const blocks = deliveryBlocks(mission);
    const editing = editable ? editedBlockStart(mission) : null;
    // A long plan (a survey) has more points than the map has room for: those with room are shown, more as one zooms in.
    const pins: { seq: number; ll: [number, number]; make: () => L.Marker }[] = [];
    blocks.forEach((b) => {
      if (b.start === editing) return;
      const ll: [number, number] = [b.delivery.at.lat, b.delivery.at.lon];
      const sel = selected !== null && selected >= b.start && selected < b.start + b.count;
      const name = i18n.t("delivery.map.marker", { n: b.start, method: i18n.t(`delivery.method.${b.delivery.method}`) });
      const icon = L.divIcon({ className: "", html: deliveryMarkerHtml(b.start, sel), iconSize: [24, 24], iconAnchor: [12, 12] });
      // Reachable with Tab, Enter opens it (Leaflet fires click), named for screen readers.
      const m = L.marker(ll, { icon, draggable: editable, zIndexOffset: 600, keyboard: true, title: name, alt: name });
      m.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        useApp.getState().set({ selectedWp: b.start });
        if (editable) editDeliveryAt(b.start);
      });
      // Right-click: the same menu as a waypoint's, for the whole delivery.
      m.on("contextmenu", (e) => {
        L.DomEvent.stop(e);
        L.DomEvent.preventDefault(e.originalEvent);
        useMapTools.getState().set({ menu: { x: e.originalEvent.clientX, y: e.originalEvent.clientY, lat: ll[0], lon: ll[1], wp: b.start } });
      });
      m.on("dragend", () => {
        const p = m.getLatLng();
        const s = useApp.getState();
        const cur = blockAt(deliveryBlocks(s.mission), b.start);
        if (cur?.start !== b.start) return;
        s.set({ mission: moveDelivery(s.mission, cur, { lat: p.lat, lon: p.lng }), missionDirty: true, selectedWp: b.start });
      });
      const tip = `${name}${editable ? `<br><span style="opacity:.7">${i18n.t("delivery.map.markerEdit")}</span>` : ""}`;
      m.bindTooltip(tip, { direction: "top", offset: [0, -12] });
      layer.addLayer(m);
    });
    mission.forEach((it: MissionItem, i: number) => {
      if (i === 0 || !isNavWithPosition(it)) return;
      const inBlock = blockAt(blocks, i);
      const ll: [number, number] = [it.x, it.y];
      // A camera target (ROI) or a home to set is a place, not a stop: its pin stands off the route.
      const onRoute = isRoutePoint(it);
      if (onRoute && pendingExit) {
        const e = tangentExit(pendingExit.c, pendingExit.r, pendingExit.ccw, it);
        pts = [e];
        segs.push(pts);
        pendingExit = null;
      }
      if (onRoute) pts.push(ll);
      const r = loiterRadius(it);
      if (r > 0) {
        layer.addLayer(L.circle(ll, { radius: r, color: ROUTE_COLOR, weight: 1.5, opacity: 0.8, dashArray: "5 4", fill: false, interactive: false }));
        if (it.command === LOITER_TO_ALT) pendingExit = { c: it, r, ccw: it.param2 < 0 };
      }
      // A delivery's rows are drawn by its package marker (or by the card's, while it is open).
      if (inBlock) return;
      const make = () => {
        const m = L.marker(ll, { icon: (editable ? planWpIcon : flyWpIcon)(String(i), selected === i, wpKind(it.command, !onRoute)), draggable: editable, zIndexOffset: 500 });
        m.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          if (editable) openPoint(i);
          else useApp.getState().set({ selectedWp: i });
        });
        // Right-click: the waypoint menu (delete, insert, height, type, fly from here), on Fly and Plan alike.
        m.on("contextmenu", (e) => {
          L.DomEvent.stop(e);
          L.DomEvent.preventDefault(e.originalEvent);
          useMapTools.getState().set({ menu: { x: e.originalEvent.clientX, y: e.originalEvent.clientY, lat: it.x, lon: it.y, wp: i } });
        });
        m.on("dragend", () => {
          const p = m.getLatLng();
          const s = useApp.getState();
          const items = s.mission.map((x, j) => (j === i ? { ...x, x: p.lat, y: p.lng } : x));
          s.set({ mission: items, missionDirty: true, selectedWp: i });
        });
        m.bindTooltip(`${i} · ${fmtNum("alt", it.z, 0)} ${unitOf("alt")}`, { direction: "top", offset: [0, -10] });
        return m;
      };
      pins.push({ seq: i, ll, make });
    });
    const offPins = showPins(mapRef.current!, layer, pins, selected);
    const legs = routeVertices(route);
    // The way back a jump flies: broken, since the route goes on to the next point after it.
    // So is the flight home after a Return row, which the ground check follows too.
    const seqs = legs.map((v) => v.seq);
    const back = legs[0]?.seq === 0 ? returnLeg(route, seqs) : null;
    const at = (seq: number) => legs.find((v) => v.seq === seq)!;
    // It ends at home, or at the rally point the vehicle picks instead.
    const ways = [...jumpLegs(route, seqs).map((j) => [at(j.from), at(j.to)]), ...(back ? [[at(back.from), backTo?.(at(back.from), legs[0]) ?? legs[0]]] : [])];
    for (const way of ways) {
      const line = way.map((v): [number, number] => [v.lat, v.lon]);
      if (editable) layer.addLayer(L.polyline(line, { color: "#0a0a0a", weight: 6, opacity: 0.45, interactive: false }));
      layer.addLayer(L.polyline(line, { color: ROUTE_COLOR, weight: editable ? 3.5 : 2.5, dashArray: editable ? "9 8" : "1 7", interactive: false }));
    }
    if (!editable) {
      for (const seg of segs) if (seg.length > 1) layer.addLayer(L.polyline(seg, { color: ROUTE_COLOR, weight: 2.5, dashArray: "6 4", interactive: false }));
      return offPins;
    }
    // A dark edge under the route keeps it readable over any map.
    for (const seg of segs) if (seg.length > 1) layer.addLayer(L.polyline(seg, { color: "#0a0a0a", weight: 6, opacity: 0.45, interactive: false }));
    for (const seg of segs) if (seg.length > 1) layer.addLayer(L.polyline(seg, { color: ROUTE_COLOR, weight: 3.5, interactive: false }));
    // Dots halfway along each leg: drag one to put a waypoint there.
    if (legs.length - 1 > MAX_LEG_DOTS) return offPins;
    for (let k = 1; k < legs.length; k++) {
      const [a, b] = [legs[k - 1], legs[k]];
      // (A leg out of a loiter to a height leaves its circle on the side, not in the middle.)
      if (b.d - a.d < 1 || blockAt(blocks, b.seq) || mission[a.seq]?.command === LOITER_TO_ALT) continue;
      const dot = L.marker([(a.lat + b.lat) / 2, (a.lon + b.lon) / 2], { icon: legDot, draggable: true, zIndexOffset: 300, keyboard: false, title: i18n.t("planList.legDot") });
      const line = L.polyline([], { color: ROUTE_COLOR, weight: 2.5, dashArray: "5 5", interactive: false });
      dot.on("click", (e) => L.DomEvent.stopPropagation(e));
      dot.on("drag", () => line.addTo(layer).setLatLngs([[a.lat, a.lon], dot.getLatLng(), [b.lat, b.lon]]));
      dot.on("dragend", () => insertOnLeg(a.seq, b.seq, dot.getLatLng().lat, dot.getLatLng().lng));
      layer.addLayer(dot);
    }
    return offPins;
  }, [mission, selected, editable, editingDelivery, vehicleHome, backTo]);

  // A phone shows the 2D map only: 3D needs the camera bar, Layers and tilt controls the small screen has no room for.
  const in3d = useMap3d((p) => (editable ? p.plan : p.fly)) && !isPhone;
  const follow3d = useMap3d((p) => p.camera === "follow");
  // Under the 3D view the 2D weather sleeps: one renderer fetches and draws at a time.
  useEffect(() => weatherRef.current?.setActive(!in3d), [in3d]);
  // Back in 2D, the Plan centre is the Leaflet map's again.
  useEffect(() => {
    const p = mapRef.current?.getCenter();
    if (editable && !in3d && p) live.planCenter = [p.lat, p.lng];
  }, [editable, in3d]);
  const locate = () => {
    setFollow(true);
    useFleet.getState().set({ follow: null, fitAll: false });
    if (in3d) useMap3d.getState().set({ camera: "follow" });
    const tel = live.t;
    if (tel?.has_position) mapRef.current?.panTo([tel.lat, tel.lon]);
  };
  // The map provider needs a key: on the 3D map too, where it stands with that map's own notices.
  const notice = problem ? (
    <button className="btn shadow-lg" onClick={() => useApp.getState().set({ drawer: "map" })}>
      <KeyRound size={13} className="text-warn" />
      {t(problem)}
    </button>
  ) : null;
  return (
    <div className={`absolute inset-0 ${in3d ? "mvx-3d-on" : ""}`}>
      {/* The map runs on under the right-edge rail, so the tabs float over it instead of a dark strip. */}
      {/* Hidden (not removed) while 3D is shown: nothing paints underneath, and 2D keeps its view for when you switch back.
          Through style, not className: Leaflet adds its own classes to this element, and a className change would wipe them. */}
      <div ref={el} className={`fly-map absolute start-0 top-0 bottom-0 ${windowed ? "end-0" : "-end-(--rail-w)"}`} style={{ visibility: in3d ? "hidden" : undefined }} />
      {in3d && (
        <Suspense fallback={<div className="absolute inset-0 z-[450] grid place-items-center bg-bg text-sm text-muted">{t("map3d.loading")}</div>}>
          <Map3D editable={editable} windowed={windowed} notice={notice} />
        </Suspense>
      )}
      {editable && <CursorInfo mapRef={mapRef} />}
      {/* In its own window the top right corner has the 2D/3D chip and + Gadget: a narrow one has no room beside them. */}
      {!in3d && (notice || tilesFailing) && <div className={`absolute left-1/2 -translate-x-1/2 top-3 z-500 ${editable ? "mt-24" : windowed ? "mt-9" : ""}`}>{notice ?? <TilesFailing />}</div>}
      {draft && <OfflineAreaPanel zoom={zoom} viewBounds={() => mapRef.current?.getBounds() ?? null} />}
      <div ref={readout} style={{ display: "none" }} className="absolute end-[calc(var(--plan-tools-end,0px)+46px)] bottom-[28px] z-500 h-[30px] px-2 rounded-md bg-panel/90 border border-line flex items-center gap-2 text-[11px] num pointer-events-none">
        <span className="text-muted" />
        <b className="text-fg font-semibold" />
      </div>
      {!in3d && !isMobile && <HeadingLegend />}
      <WeatherBar />
      {windowed && <FullscreenButton />}
      {/* Map buttons, bottom right, stacked upwards. Floating cards keep clear of them. */}
      {/* The same buttons in 3D (above the 3D view): Follow switches the 3D camera to follow. */}
      <div ref={buttons} data-map-buttons className={`absolute end-[calc(var(--plan-tools-end,0px)+0.625rem)] z-500 flex flex-col-reverse gap-1.5 ${isMobile ? "bottom-2.5" : "bottom-[28px]"} ${in3d && editable ? "hidden" : ""}`}>
        {isMobile && !editable ? (
          <LocateButton following={in3d ? follow3d : follow} locate={locate} />
        ) : (
          <button className={`btn w-[30px] h-[30px] p-0 ${(in3d ? follow3d : follow) ? "text-primary" : ""}`} title={t("map.follow")} onClick={locate}>
            <Crosshair size={15} />
          </button>
        )}
        {!editable && !windowed && !isMobile && <VirtualSticksToggle />}
        {!editable && !isMobile && <FitFleetButton />}
      </div>
    </div>
  );
}

/**
 * Phones and tablets: one button in the corner instead of three. It goes to the
 * vehicle and follows it; pressed again with a fleet it shows all of them. The
 * on-screen joystick is on the More page.
 */
function LocateButton({ following, locate }: { following: boolean; locate: () => void }) {
  const { t } = useTranslation();
  const fleet = useFleetShown();
  const all = useFleet((f) => f.fitAll && f.follow === null);
  const on = following && !all;
  const toAll = fleet && on;
  const label = t(toAll ? "fleet.fitAll" : "map.follow");
  return (
    <button className={`btn w-11 h-11 p-0 rounded-full bg-panel/90 shadow-[0_4px_14px_rgba(0,0,0,.35)] ${on || all ? "text-primary" : ""}`} title={label} aria-label={label} onClick={toAll ? fitFleet : locate}>
      {all ? <Maximize2 size={19} /> : <Crosshair size={20} />}
    </button>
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

/** Room for the cards over the map when framing something, less on a small map (the Fly map as an inset). */
function padded(map: L.Map, topLeft: [number, number], bottomRight: [number, number]): L.FitBoundsOptions {
  const { x, y } = map.getSize();
  const [l, r] = fitPadding(x, topLeft[0], bottomRight[0]);
  const [t, b] = fitPadding(y, topLeft[1], bottomRight[1]);
  return { paddingTopLeft: [l, t], paddingBottomRight: [r, b] };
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
