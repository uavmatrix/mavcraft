// The 3D view: the map you use draped over terrain, with the vehicle, fleet,
// trail, traffic and mission in 3D. Loaded only when 3D is switched on, so
// CesiumJS costs nothing otherwise. Fly: camera modes follow the vehicle.
// Plan: drag pins up or down for altitude, and see where the route comes too
// close to the ground or buildings, with a one-click fix.
import { blockAt, deliveryBlocks, moveDelivery } from "../../lib/delivery";
import { editDeliveryAt, editedBlockStart, useDelivery } from "../../lib/deliveryState";
import "@cesium/engine/Source/Widget/CesiumWidget.css";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, KeyRound, Minus, Plus } from "lucide-react";
import { Scene3D, type Picked, type SourceProblem } from "./scene";
import { tools3d } from "./tools3d";
import { shapes3d } from "./shapes3d";
import { extras3d } from "./extras3d";
import { airspace3d } from "./airspace3d";
import { weather3d } from "./weather3d";
import { pluginLayers3d } from "./pluginLayers3d";
import { plan3d } from "./plan3d";
import { preview3d } from "./preview3d";
import { isStale, telemetryAge } from "../../lib/staleness";
import { labelParts, noLinkAge, type LabelSource } from "../../lib/vehicleLabel";
import i18n from "../../i18n";
import { geoClickAt } from "../../lib/geofence";
import { useMapTools } from "../../lib/mapTools";
import type { MissionItem } from "../../lib/core";
import { resolveMap } from "../../lib/maps";
import { groundElevation, importedSets, mapView, useOffline } from "../../lib/offline";
import { live, useApp } from "../../lib/store";
import { currentUsage, loadKeys, nearLimit, tiltDeg, useKeys, useMap3d, useUsage, view3d } from "../../lib/map3d";
import { useVehicleHomeKey } from "../../lib/homeItem";
import { computeProfile, looksProfile, useFlightKey, useProfilePrefs, type Profile } from "../../lib/terrainProfile";
import { insertOnLeg } from "../../lib/missionEdit";
import { refreshMissionProgress, useMissionProgress } from "../../lib/missionProgressLive";
import { trailRuns, trails } from "../../lib/traffic";
import { usePlanRoomy } from "../../lib/planDock";
import { legClearance, samplesKey, useBuildingTops, type LegClearance } from "../../lib/clearance";
import { activeVehicleColor, fleetLive, makeActive, select, useFleet, vehicleColor, vehicleIconSize, vehicleLabelsShown, vehicleName } from "../../lib/fleet";
import { frameIcon, vehicleIconSvg } from "../vehicleIcon";
import { iconPx } from "../../lib/iconSize";
import { mapMoved, openPoint, planMap } from "../../lib/planMap";
import { DRAW_SNAP, drawClick, drawHover, drawing } from "../../lib/mapDraw";
import { addWaypointAt } from "../../lib/planClick";
import { fmtNum, unitOf } from "../../lib/units";
import { areaRev, boundsAround, lastArea, rangeForZoom, save3d, saved3d, saveOnClose, setArea, viewKey, zoomForRange } from "../../lib/flyMapView";
import { newTileHealth, noteTile } from "../../lib/tileHealth";
import { TilesFailing } from "../TilesFailing";
import { useBlocker } from "../../lib/placement";

/** A click on a vehicle or traffic icon on the 3D Fly map; true when used. */
function pickThing(what: Picked, how: "click" | "double" | "menu", x: number, y: number, multi: boolean): boolean {
  if (what.icao !== undefined) {
    if (how !== "click") return false;
    const t = live.traffic.find((x) => x.icao === what.icao);
    useApp.getState().set({ trafficSel: what.icao, trafficSelTarget: t ?? null });
    return true;
  }
  const sysid = what.veh === "active" ? live.t?.sysid : what.veh;
  if (!sysid) return false;
  if (how === "menu") useFleet.getState().set({ menu: { x, y, sysid } });
  else if (how === "double") void makeActive(sysid);
  // One vehicle alone: nothing to select.
  else if (what.veh !== "active" || useFleet.getState().vehicles.length > 1) select(sysid, multi);
  else return false;
  return true;
}

const NO_LINK = "#8b8f96";

/**
 * A vehicle's tag in 3D: its name and the values picked for the 2D map's vehicle label.
 * Empty when the "Vehicle label" setting hides labels, as on the 2D map.
 */
function tagText(v: LabelSource, activeSysid: number | undefined, noLinkMs?: number): string {
  if (!vehicleLabelsShown(activeSysid)) return "";
  const fields = useApp.getState().settings.vehicleLabelFields;
  const parts = labelParts(v, fields, i18n.t.bind(i18n), noLinkMs).map((p) => p.text);
  // The name as on the 2D label: when picked, when nothing else shows, or while the link is lost.
  const named = fields.includes("name") || parts.length === 0 || noLinkAge(v, noLinkMs) !== undefined;
  return (named ? [vehicleName(v.sysid), ...parts] : parts).join("  ");
}

const alt = (m: number) => `${fmtNum("alt", m, 0)} ${unitOf("alt")}`;

/** Whether a place on the ground is under a click (canvas pixels), near enough to mean it. */
function onScreen(scene: Scene3D, q: { lat: number; lon: number }, px: { x: number; y: number }): boolean {
  const p = scene.screenOf(q.lat, q.lon);
  return !!p && Math.hypot(p.x - px.x, p.y - px.y) <= DRAW_SNAP;
}

/** `notice`: what the map says in 2D and 3D alike (its provider needs a key), over this one's own. */
export default function Map3D({ editable, windowed = false, notice }: { editable: boolean; windowed?: boolean; notice?: ReactNode }) {
  const { t } = useTranslation();
  const el = useRef<HTMLDivElement>(null);
  const credits = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<Scene3D | null>(null);
  // Gadgets, video tiles and other cards keep clear of the compass, zoom and tilt, as of the 2D map's buttons.
  const buttons = useRef<HTMLDivElement>(null);
  useBlocker("map3dButtons", buttons);
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState<SourceProblem>(null);
  const [cam, setCam] = useState({ heading: 0, pitch: -0.7 });
  const [legs, setLegs] = useState<LegClearance[]>([]);
  /** The building surface in the scene (Scene3D.surfaceKey); clearance remeasures when it changes. */
  const [surface, setSurface] = useState("none#0");
  const prefs = useMap3d();
  const keys = useKeys((s) => s.keys);
  const keysLoaded = useKeys((s) => s.loaded);
  const mapKey = useApp((s) => {
    const m = s.settings;
    return JSON.stringify([m.mapProvider, m.mapType, m.mapDark, m.mapTokens, m.mapboxAccount, m.mapboxStyle, m.customTileUrl, m.customTileAttribution]);
  });
  const importedKey = useOffline((s) => JSON.stringify(importedSets(s.sets)));
  const mission = useApp((s) => s.mission);
  const selected = useApp((s) => s.selectedWp);
  const editingDelivery = useDelivery((s) => (s.delivery ? s.block : null));
  const provider = useApp((s) => s.settings.elevationProvider);
  const minClearance = useProfilePrefs((p) => p.minClearance);
  const roomy = usePlanRoomy();
  const profileOpen = useApp((st) => st.settings.planMode !== "table");
  const usage = currentUsage(useUsage());

  // Create the scene once.
  useEffect(() => {
    void loadKeys();
    let scene: Scene3D;
    let tools: ReturnType<typeof tools3d> | null = null;
    let shapes: ReturnType<typeof shapes3d> | null = null;
    let extras: ReturnType<typeof extras3d> | null = null;
    let airspace: ReturnType<typeof airspace3d> | null = null;
    let weather: ReturnType<typeof weather3d> | null = null;
    let pluginLayers: ReturnType<typeof pluginLayers3d> | null = null;
    let plan: ReturnType<typeof plan3d> | null = null;
    let preview: ReturnType<typeof preview3d> | null = null;
    try {
      scene = new Scene3D(el.current!, {
        editable,
        credits: credits.current!,
        onMoveWp: (seq, ch) => {
          const s = useApp.getState();
          // A delivery moves as a whole (Shift-drag of its package pin); its heights are set in its card.
          const blk = blockAt(deliveryBlocks(s.mission), seq);
          if (blk) {
            if (ch.lat !== undefined && ch.lon !== undefined && blk.start === seq)
              s.set({ mission: moveDelivery(s.mission, blk, { lat: ch.lat, lon: ch.lon }), missionDirty: true, selectedWp: seq });
            return;
          }
          const items = s.mission.map((x, i) =>
            i !== seq ? x : ch.dz !== undefined ? { ...x, z: Math.round((x.z + ch.dz) * 10) / 10 } : { ...x, x: ch.lat ?? x.x, y: ch.lon ?? x.y },
          );
          s.set({ mission: items, missionDirty: true, selectedWp: seq });
        },
        onSelectWp: (seq) => {
          if (editable) openPoint(seq);
          else useApp.getState().set({ selectedWp: seq });
          // A delivery's pin on the Plan map opens its card, as on the 2D map.
          if (editable) editDeliveryAt(seq);
        },
        // The fence or rally list takes the click when open, as on the 2D Plan map.
        // A measure or camera point being picked takes the click first, as on the 2D Plan map.
        // Then what is being drawn, before anything that adds to a list.
        onClickGround: (lat, lon, px) => void (tools?.click({ lat, lon }) || drawClick({ lat, lon }, (q) => onScreen(scene, q, px)) || geoClickAt(lat, lon) || addWaypointAt(lat, lon)),
        onCamera: (heading, pitch) => {
          setCam({ heading, pitch });
          if (editable) {
            for (const f of view3d.moved) f();
            mapMoved();
          }
        },
        onUserCamera: () => useMap3d.getState().set({ camera: "follow" }),
        // Fly: the same right-click menu and map tools as the 2D map.
        // Plan too, with "Add waypoint here" in it.
        onContext: (x, y, at) => useMapTools.getState().set({ menu: tools?.menuAt(x, y) ?? { x, y, lat: at.lat, lon: at.lon, amsl: at.amsl } }),
        // A mission item's pin: its own menu (delete, insert, height, type), on Fly and Plan.
        onWpMenu: (seq, x, y) => {
          const it = useApp.getState().mission[seq];
          if (it) useMapTools.getState().set({ menu: { x, y, lat: it.x, lon: it.y, wp: seq } });
        },
        onFlyClick: editable
          ? undefined
          : (at) => {
              // A click on the ground lets go of a selected traffic target, as on the 2D map.
              const s = useApp.getState();
              const m = useMapTools.getState();
              if (s.trafficSel && !m.roiPick && !m.measureFrom) s.set({ trafficSel: null, trafficSelTarget: null });
              return tools?.click(at) ?? false;
            },
        drawing: editable ? drawing : undefined,
        onHover: (pick) => {
          if (editable && drawing()) {
            const at = pick();
            drawHover(at && { lat: at.lat, lon: at.lon });
          }
          tools?.hover(pick);
        },
        // Vehicles and traffic: select, make active, their menu; as on the 2D map.
        onPick: editable ? undefined : pickThing,
      });
      // Plan too: measuring and points of interest, as on the 2D Plan map.
      tools = tools3d(scene);
      if (!editable) extras = extras3d(scene);
      shapes = shapes3d(scene, !editable);
      airspace = airspace3d(scene);
      weather = weather3d(scene);
      pluginLayers = pluginLayers3d(scene);
      if (editable) {
        plan = plan3d(scene);
        // A leg's dot dragged somewhere: a waypoint there.
        let to: { lat: number; lon: number } | null = null;
        scene.onHandle((key, ev, at) => {
          const leg = /^leg-(\d+)-(\d+)$/.exec(key);
          if (!leg) return;
          if (ev === "start") to = null;
          else if (ev === "move" && at) scene.moveLegDot(key, (to = at));
          else if (ev === "end" && to) insertOnLeg(Number(leg[1]), Number(leg[2]), to.lat, to.lon);
        });
      }
      // The mission preview's ghost: on every 3D map, as on every 2D one.
      preview = preview3d(scene);
    } catch {
      setFailed(true);
      return;
    }
    sceneRef.current = scene;
    // The Plan map's cursor info box reads the ground under the mouse from here.
    const pick3d = (x: number, y: number) => scene.pickClient(x, y);
    if (editable) view3d.pick = pick3d;
    const pin3d = (seq: number) => scene.pinOnScreen(seq);
    if (editable) {
      planMap.solid = pin3d;
      mapMoved();
    }
    // Shown somewhere else on purpose: the camera stops following the vehicle, as the 2D map does.
    const letGo = () => {
      if (!editable && useMap3d.getState().camera !== "free") useMap3d.getState().set({ camera: "free" });
    };
    // The camera waits for the height of the ground; only the newest place asked for counts.
    let asked = 0;
    // Until the camera is put somewhere it shows the whole globe: not a view to come back to.
    let placed = false;
    const onGround = (lat: number, lon: number, place: (ground: number) => void) => {
      const id = ++asked;
      void groundElevation(lat, lon).then((g) => {
        if (id !== asked || scene.widget.isDestroyed()) return;
        place(g ?? 0);
        placed = true;
      });
    };
    // "Show on map" (a Plan finding, an aircraft): the camera goes over the place, keeping its distance and angle.
    const focus = (lat: number, lon: number) => {
      letGo();
      const range = scene.viewArea()?.range ?? 2000;
      const cam = scene.widget.scene.camera;
      const [heading, pitch] = [cam.heading, cam.pitch];
      onGround(lat, lon, (g) => scene.frameArea(lat, lon, range, g, heading, pitch));
    };
    view3d.focus.add(focus);
    // "Show the whole flight", an offline area, a plan just opened: all of it in view.
    const fit = (points: { lat: number; lon: number }[]) => {
      letGo();
      onGround(points[0].lat, points[0].lon, (g) => scene.frameRoute(points, g));
    };
    view3d.fit.add(fit);
    scene.setCamera(editable ? "free" : useMap3d.getState().camera);
    // The area as this map last left it: saved with the camera, so another page's map that opens
    // before this one closes still counts as having moved it.
    let ownRev = 0;
    // On the Plan map, new items with no position go to the middle of what is shown.
    const publishCentre = () => {
      const a = scene.viewArea();
      if (!a) return;
      if (editable) live.planCenter = [a.lat, a.lon];
      // The area for the other page's map to open over (see FlyMap).
      const { heightPx, fovY } = scene.viewSize();
      const zoom = Math.min(Math.max(zoomForRange(a.range, a.lat, heightPx, fovY), 2), 21);
      mapView.bounds = boundsAround(a.lat, a.lon, zoom, scene.widget.scene.canvas.clientWidth, heightPx);
      mapView.zoom = zoom;
      setArea(viewKey(windowed), { center: [a.lat, a.lon], zoom, centered: live.t?.has_position ? "fix" : "" });
      ownRev = areaRev(viewKey(windowed));
    };
    const offMoveEnd = scene.widget.scene.camera.moveEnd.addEventListener(publishCentre);
    // Back from another page: the Fly camera exactly as it was left, unless
    // another map (the Plan map) looked at another area since: then over that
    // area, from the same angle, as the 2D Fly map does.
    const key = viewKey(windowed);
    const restore = editable ? null : saved3d(key);
    const area = lastArea(key);
    const areaMoved = !!area && (!restore || restore.areaRev !== areaRev(key));
    // A restored camera matches the area it was saved with, not a newer one (until it is framed there).
    ownRev = restore ? (restore.areaRev ?? 0) : areaRev(key);
    if (restore) scene.restoreView(restore);
    const { heightPx, fovY } = scene.viewSize();
    const areaRange = area ? rangeForZoom(area.zoom, area.center[0], heightPx, fovY) : 0;
    // The Follow camera keeps following the vehicle; it takes the area's distance.
    if (!editable && area && areaMoved && useMap3d.getState().camera === "follow") scene.setPendingFollowRange(areaRange);
    // Else start where the 2D map was looking (or the vehicle).
    const tel = live.t;
    const c = restore ? null : tel?.has_position ? { lat: tel.lat, lon: tel.lon } : live.mapCenter ? { lat: live.mapCenter[0], lon: live.mapCenter[1] } : null;
    // On the Plan map the route is framed instead, once it is drawn; with no
    // route, it opens over the area last looked at on any map (the Fly map, say).
    const routeFramed = editable && useApp.getState().mission.length > 1;
    placed = !!restore;
    if (!routeFramed && area && areaMoved && (editable || useMap3d.getState().camera === "free")) {
      const [lat, lon] = area.center;
      const cam = scene.widget.scene.camera;
      const angle = restore ? ([cam.heading, cam.pitch] as const) : null;
      onGround(lat, lon, (g) => (angle ? scene.frameArea(lat, lon, areaRange, g, angle[0], angle[1]) : scene.frameArea(lat, lon, areaRange, g)));
    } else if (!routeFramed && c) onGround(c.lat, c.lon, (g) => scene.frameRoute([c], g));
    else placed = true;

    let raf = 0;
    let last = 0;
    let lastFleet = -1;
    let lastTraffic = -1;
    let lastSel: string | null = null;
    let lastLook = "";
    let groundAt = 0;
    let tagAt = 0;
    let tag = "";
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      // At most 30 updates a second; the scene renders only when something moved.
      if (now - last < 33) return;
      last = now;
      const t = live.t;
      const app = useApp.getState();
      shapes?.frame();
      preview?.frame();
      // No link: a grey icon, and the tag says how long, as on the 2D map.
      const silent = t && isStale(t, live.at, now) ? telemetryAge(t, live.at, now) : undefined;
      const icon = t ? vehicleIconSvg(frameIcon(t.class, t.mav_type, app.profile?.kind.vtol), silent !== undefined ? NO_LINK : activeVehicleColor(t.sysid), iconPx(40, vehicleIconSize(t.sysid)), app.settings.vehicleIconStyle) : "";
      // The Plan map shows the vehicle too, without its label, as the 2D Plan map does.
      if (t && !editable && now - tagAt > 250) {
        tagAt = now;
        // Script values and mode names come with the fleet entry, for the active vehicle too (as on the 2D label).
        const own = useFleet.getState().vehicles.find((v) => v.sysid === t.sysid);
        tag = tagText(own ? { ...t, named: own.named, commands: own.commands } : t, t.sysid, silent);
      }
      scene.updateVehicle(t, icon, t ? tag : "");
      // The trail the 2D map draws, flown before 3D opened too.
      scene.syncTrail(live.trail, live.trailRev);
      // What it has flown of the mission on screen.
      if (!editable) {
        refreshMissionProgress(now);
        scene.setProgress(useMissionProgress.getState().p);
      }
      // The other vehicles on Plan too, as on the 2D Plan map.
      if (fleetLive.rev !== lastFleet) {
        lastFleet = fleetLive.rev;
        scene.updateFleet(
          useFleet.getState().vehicles,
          t?.sysid ?? null,
          (v) => vehicleIconSvg(frameIcon(v.class, v.mav_type, v.vtol), vehicleColor(v.sysid), 32, app.settings.vehicleIconStyle),
          // No tags on Plan, as for the active vehicle and on the 2D Plan map.
          (v) => (editable ? "" : tagText(v, t?.sysid)),
          fleetLive.trails,
          (v) => vehicleColor(v.sysid),
        );
      }
      if (!editable) {
        tools?.frame();
        extras?.frame();
      }
      // ADS-B traffic on Plan too, as on the 2D Plan map.
      const look = `${app.settings.adsbShow} ${app.settings.adsbLabels}`;
      if (live.trafficRev !== lastTraffic || app.trafficSel !== lastSel || look !== lastLook) {
        lastLook = look;
        lastTraffic = live.trafficRev;
        lastSel = app.trafficSel;
        scene.updateTraffic(live.traffic, {
          show: app.settings.adsbShow,
          labels: app.settings.adsbLabels,
          selected: lastSel,
          // Trails in the 2D map's colours; the selected aircraft's whole trail.
          trail: (a) => trailRuns(trails.get(a.icao) ?? [], a, a.icao === lastSel, now),
        });
      }
      // Ground under the vehicle (for the drop line), now and then.
      if (t?.has_position && now - groundAt > 1000) {
        groundAt = now;
        const at = { lat: t.lat, lon: t.lon };
        void groundElevation(at.lat, at.lon).then((g) => scene.setGroundUnderVehicle(g));
      }
    };
    raf = requestAnimationFrame(loop);
    // Kept only when the page is left; switching 3D off forgets it, so 3D
    // next opens where the 2D map is looking.
    const saveView = () => {
      if (!editable && (placed || !useMap3d.getState().fly)) save3d(viewKey(windowed), useMap3d.getState().fly ? { ...scene.saveView(), areaRev: ownRev } : null);
    };
    // The map window closing ends its page without this cleanup running.
    const stopSaving = editable || !windowed ? null : saveOnClose(saveView);
    return () => {
      cancelAnimationFrame(raf);
      offMoveEnd?.();
      tools?.remove();
      shapes?.remove();
      extras?.remove();
      airspace?.remove();
      weather?.remove();
      pluginLayers?.remove();
      plan?.remove();
      preview?.remove();
      stopSaving?.();
      saveView();
      if (view3d.pick === pick3d) view3d.pick = null;
      if (planMap.solid === pin3d) {
        planMap.solid = null;
        mapMoved();
      }
      view3d.focus.delete(focus);
      view3d.fit.delete(fit);
      scene.destroy();
      sceneRef.current = null;
    };
  }, [editable]);

  // Imagery follows the map settings. Its tiles are counted: when none load, the map says so.
  const [tilesFailing, setTilesFailing] = useState(false);
  useEffect(() => {
    const scene = sceneRef.current;
    setTilesFailing(false);
    if (!scene) return;
    const health = newTileHealth();
    scene.onTile = (ok) => setTilesFailing(noteTile(health, ok));
    scene.setImagery(resolveMap(useApp.getState().settings, JSON.parse(importedKey)));
    return () => {
      scene.onTile = null;
    };
  }, [mapKey, importedKey, failed]);

  // Terrain and buildings.
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || !keysLoaded) return;
    let gone = false;
    void scene
      .setSources({ terrain: prefs.terrain, buildings: prefs.buildings, exaggeration: prefs.exaggeration, cesiumKey: keys.cesium, googleKey: keys.google })
      .then((p) => {
        if (gone) return;
        setProblem(p);
        // Buildings appeared, went or changed: measure again.
        setSurface(scene.surfaceKey);
      });
    return () => {
      gone = true;
    };
  }, [prefs.terrain, prefs.buildings, prefs.exaggeration, keys.cesium, keys.google, keysLoaded]);

  useEffect(() => {
    if (!editable) sceneRef.current?.setCamera(prefs.camera);
  }, [prefs.camera, editable]);

  // Fit fleet (the map button, the Fleet panel): frame every vehicle with a free camera, and
  // keep them in view as they move until the camera is taken over or Fit fleet is turned off.
  useEffect(() => {
    if (editable) return;
    let fitting = false;
    const fit = (onlyIfOut: boolean) => {
      const scene = sceneRef.current;
      const f = useFleet.getState();
      if (!scene) return;
      const pts = (fleetLive.vehicles.length ? fleetLive.vehicles : f.vehicles).filter((v) => v.has_position).map((v) => ({ lat: v.lat, lon: v.lon }));
      if (pts.length < 2) return;
      if (onlyIfOut && pts.every((p) => scene.inView(p.lat, p.lon))) return;
      if (useMap3d.getState().camera !== "free") useMap3d.getState().set({ camera: "free" });
      void groundElevation(pts[0].lat, pts[0].lon).then((g) => !scene.widget.isDestroyed() && scene.frameRoute(pts, g ?? 0));
    };
    const unsub = useFleet.subscribe((f, prev) => {
      if (f.fitRev !== prev.fitRev) {
        fitting = true;
        fit(false);
      } else if (!f.fitAll || f.follow !== null) fitting = false;
    });
    const unsubCam = useMap3d.subscribe((p, prev) => p.camera !== prev.camera && p.camera !== "free" && (fitting = false));
    // Dragging or scrolling the view hands it back to the user.
    const canvas = el.current;
    const stop = () => (fitting = false);
    canvas?.addEventListener("pointerdown", stop);
    canvas?.addEventListener("wheel", stop, { passive: true });
    const id = window.setInterval(() => fitting && fit(true), 1000);
    return () => {
      unsub();
      unsubCam();
      canvas?.removeEventListener("pointerdown", stop);
      canvas?.removeEventListener("wheel", stop);
      window.clearInterval(id);
    };
  }, [editable]);


  // The mission: profile, building tops (when buildings are on), clearance.
  const vHome = useVehicleHomeKey();
  // How the vehicle flies home after a Return row and to a landing (the one connected, else the one planned for):
  // checked again when that changes, as the Plan toolbar's check is.
  const flight = useFlightKey();
  const turn = useRef(0);
  useEffect(() => {
    const my = ++turn.current;
    const timer = window.setTimeout(async () => {
      const scene = sceneRef.current;
      if (!scene) return;
      const items: MissionItem[] = mission;
      const p: Profile | null = items.length > 1 ? ((await computeProfile(items, minClearance, groundElevation).catch(() => null)) ?? (await looksProfile(items, groundElevation).catch(() => null))) : null;
      if (my !== turn.current) return;
      const zOf = (seq: number) => items[seq]?.z ?? 0;
      let tops: (number | null)[] | null = null;
      // Draw at once with what is known; buildings follow when measured.
      const draw = () => {
        const l = p ? legClearance(p, tops, minClearance, zOf) : [];
        scene.setMission(items, p, l, selected, minClearance, tops, editable ? editedBlockStart(items) : null);
        setLegs(l);
      };
      draw();
      if (p && surface.split("#")[0] !== "none") {
        const st = useBuildingTops.getState();
        const key = samplesKey(p.samples);
        tops = st.key === key && st.surface === surface ? st.tops : await scene.buildingTops(p.samples);
        if (my !== turn.current) return;
        if (tops) {
          useBuildingTops.setState({ key, surface, tops });
          draw();
        }
      }
    }, editable ? 150 : 400);
    return () => window.clearTimeout(timer);
  }, [mission, selected, minClearance, provider, surface, editable, editingDelivery, vHome, flight]);

  // Warn once per session when Google use passes 80 % of the user's budget.
  const googleNear = prefs.buildings === "google" && prefs.warnUsage && nearLimit(usage.google, prefs.googleMonthlyLimit);

  if (failed)
    return (
      <div className="absolute inset-0 z-[450] grid place-items-center bg-bg text-sm text-muted">
        <div className="flex flex-col items-center gap-3">
          <span>{t("map3d.noWebgl")}</span>
          <button className="btn" onClick={() => useMap3d.getState().set(editable ? { plan: false } : { fly: false })}>
            {t("map3d.back2d")}
          </button>
        </div>
      </div>
    );

  const worst = legs.length ? legs.reduce((a, b) => (b.clearance < a.clearance ? b : a)) : null;
  const openDrawer = () => useApp.getState().set({ drawer: "map" });
  const inProfile = roomy && profileOpen;
  // Plan's hint and the "unsaved plan" card stand at the top of the map, and in its own window the 2D/3D chip: these go under them.
  const under = editable ? "mt-24" : windowed ? "mt-9" : "";
  return (
    <div className="absolute inset-0 z-[450]">
      {/* Like the 2D map, the scene runs on under the right-edge rail, so no strip is left uncovered. The controls stay clear of the rail. */}
      <div ref={el} className={`mvx-3d absolute start-0 top-0 bottom-0 bg-[#1c2420] ${windowed ? "end-0" : "-end-(--rail-w)"}`} />
      <div className={`absolute left-1/2 -translate-x-1/2 top-2.5 z-10 flex flex-col items-center gap-1.5 ${under}`}>
        {notice}
        {problem && (
          <button className="btn shadow-lg text-xs" onClick={openDrawer}>
            <KeyRound size={13} className="text-warn" />
            {t(`map3d.problem.${problem.what}${problem.why === "key" ? "Key" : "Failed"}`)}
          </button>
        )}
        {googleNear && (
          <button className="btn shadow-lg text-xs" onClick={openDrawer}>
            <AlertTriangle size={13} className="text-warn" />
            {t("map3d.usageWarn", { used: usage.google, limit: prefs.googleMonthlyLimit })}
          </button>
        )}
        {tilesFailing && <TilesFailing />}
      </div>
      {/* Compass, zoom and tilt, right side under the top buttons (the 2D/3D chip folds into the top bar on Fly). */}
      <div ref={buttons} className={`absolute end-[calc(var(--plan-tools-end,0px)+0.625rem)] ${editable ? "top-[88px]" : "top-[46px]"} z-10 flex flex-col items-center gap-1.5`}>
        <button
          className="w-[46px] h-[46px] rounded-full bg-panel/85 border border-line grid place-items-center hover:border-primary"
          title={t("map3d.north")}
          aria-label={t("map3d.north")}
          onClick={() => sceneRef.current?.north()}
        >
          <svg width="30" height="30" viewBox="-15 -15 30 30" style={{ transform: `rotate(${(-cam.heading * 180) / Math.PI}deg)` }}>
            <text x="0" y="-8" textAnchor="middle" fontSize="8" fontWeight="700" fill="var(--color-primary, #f97316)">
              N
            </text>
            <path d="M0,-5 L3.5,6 L0,3.5 L-3.5,6 Z" fill="#f97316" />
          </svg>
        </button>
        <div className="flex flex-col rounded-md bg-panel/85 border border-line overflow-hidden">
          <button className="w-[30px] h-[28px] grid place-items-center hover:text-primary" title={t("map3d.zoomIn")} aria-label={t("map3d.zoomIn")} onClick={() => sceneRef.current?.zoom(true)}>
            <Plus size={14} />
          </button>
          <button className="w-[30px] h-[28px] grid place-items-center hover:text-primary border-t border-line" title={t("map3d.zoomOut")} aria-label={t("map3d.zoomOut")} onClick={() => sceneRef.current?.zoom(false)}>
            <Minus size={14} />
          </button>
        </div>
        <span className="px-1.5 py-0.5 rounded bg-panel/85 border border-line text-[10.5px] num text-muted">{t("map3d.tilt", { v: tiltDeg(cam.pitch) })}</span>
      </div>
      {/* Plan: the worst leg, with its fix. The height profile under the map says the same, with the same button. */}
      {editable && worst && !inProfile && (
        <div className="absolute start-[calc(var(--plan-tools-w,0px)+0.625rem)] bottom-[28px] z-10 max-w-[calc(100%-var(--plan-tools-w,0px)-var(--plan-tools-end,0px)-80px)] rounded-md bg-[#2a1210]/95 border border-bad/60 px-3 py-1.5 text-[12.5px] flex items-center gap-2 shadow-lg">
          <AlertTriangle size={14} className="text-bad shrink-0" />
          <span>
            {t("map3d.leg", { from: worst.fromSeq, to: worst.seq, clear: alt(worst.clearance), what: t(`map3d.what.${worst.by}`), min: alt(minClearance) })}
          </span>
          {worst.fix && (
            <button
              className="text-primary font-semibold hover:underline whitespace-nowrap"
              onClick={() => {
                const s = useApp.getState();
                const f = worst.fix!;
                s.set({ mission: s.mission.map((x, i) => (i === f.seq ? { ...x, z: f.z } : x)), missionDirty: true, selectedWp: f.seq });
              }}
            >
              {t("map3d.fix", { seq: worst.fix.seq, z: alt(worst.fix.z) })}
            </button>
          )}
          {legs.length > 1 && <span className="text-dim whitespace-nowrap">{t("map3d.more", { count: legs.length - 1 })}</span>}
        </div>
      )}
      <div ref={credits} className="mvx-3d-credits absolute end-2.5 bottom-1 z-10 max-w-[70%] whitespace-nowrap overflow-hidden text-end text-[10px] text-white/70" />
    </div>
  );
}
