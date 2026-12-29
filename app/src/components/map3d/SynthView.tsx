// Synthetic vision: the map draped over terrain, seen from the vehicle, for
// behind the HUD or as a camera view of its own. Lazy loaded like the 3D map,
// so CesiumJS costs nothing until it is turned on. The camera follows the
// vehicle's attitude with the HUD's own smoothing, so the terrain horizon and
// the HUD's horizon move together, and its position runs on between position
// samples (lib/posPredict), so the terrain glides at display rate instead of
// stepping forward with each sample.
import "@cesium/engine/Source/Widget/CesiumWidget.css";
import { useEffect, useRef, useState } from "react";
import { Scene3D } from "./scene";
import type { MissionItem } from "../../lib/core";
import { resolveMap } from "../../lib/maps";
import { groundElevation, importedSets, useOffline } from "../../lib/offline";
import { live, useApp } from "../../lib/store";
import { loadKeys, useKeys, useMap3d } from "../../lib/map3d";
import { useVehicleHomeKey } from "../../lib/homeItem";
import { computeProfile, useFlightKey, type Profile } from "../../lib/terrainProfile";
import { fleetLive, useFleet, vehicleColor, vehicleName } from "../../lib/fleet";
import { frameIcon, vehicleIconSvg } from "../vehicleIcon";
import { newHudSmooth, stepHudSmooth } from "../../lib/hudSmooth";
import { newPosPredict, stepPosPredict } from "../../lib/posPredict";
import { cameraAxes, hudPitch, matchHud, servoTilt, useSynth, vfovOf } from "../../lib/synthView";
import { usePayload, watchPayload } from "../../lib/payload";

/** Show the terrain this long after its first frame even if tiles are still loading. */
const READY_AFTER_MS = 2500;
/** Draw at display rate, but no faster than about 60 fps: on a 120 or 144 Hz
 *  screen every second frame, so the GPU does half the work at an even pace. */
const MIN_FRAME_MS = 16;
/** Ground lookups in a row (one a second) that may fail before the terrain is taken away. */
const GROUND_MISSES = 3;

interface Props {
  /** A camera view of its own: the field of view and tilt from the settings. Behind
   *  the HUD (false) it always lines up with the HUD: its scale, no tilt. */
  asCamera?: boolean;
  /** The terrain is showing: the vehicle has a position and the first tiles are in. */
  onReady?: (ready: boolean) => void;
}

export default function SynthView({ asCamera = false, onReady }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const el = useRef<HTMLDivElement>(null);
  const credits = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<Scene3D | null>(null);
  const [failed, setFailed] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const p = useSynth();
  const terrain = useMap3d((s) => s.terrain);
  const buildings = useMap3d((s) => s.buildings);
  const keys = useKeys((s) => s.keys);
  const keysLoaded = useKeys((s) => s.loaded);
  const mapKey = useApp((s) => {
    const m = s.settings;
    return JSON.stringify([m.mapProvider, m.mapType, m.mapDark, m.mapTokens, m.mapboxAccount, m.mapboxStyle, m.customTileUrl, m.customTileAttribution]);
  });
  const importedKey = useOffline((s) => JSON.stringify(importedSets(s.sets)));
  const mission = useApp((s) => s.mission);
  const provider = useApp((s) => s.settings.elevationProvider);
  const readyCb = useRef(onReady);
  readyCb.current = onReady;
  // Matching the HUD: the view is a little taller, so its centre sits on the HUD's horizon.
  const match = !asCamera || p.fov <= 0;
  const hud = matchHud(size.w, size.h);
  const extra = match ? hud.extra : 0;
  const view = useRef({ vfov: 60 });
  view.current.vfov = match ? hud.vfov : vfovOf(p.fov, size.w / Math.max(1, size.h));

  useEffect(() => {
    const b = box.current;
    if (!b) return;
    const ro = new ResizeObserver(() => setSize({ w: b.clientWidth, h: b.clientHeight }));
    ro.observe(b);
    return () => ro.disconnect();
  }, []);

  // A gimbal tilt needs the payload state.
  useEffect(() => (asCamera && p.tiltSource === "gimbal" ? watchPayload() : undefined), [asCamera, p.tiltSource]);
  const cam = useRef(asCamera);
  cam.current = asCamera;

  // Create the scene once.
  useEffect(() => {
    void loadKeys();
    let scene: Scene3D;
    try {
      scene = new Scene3D(el.current!, {
        editable: false,
        fpv: true,
        credits: credits.current!,
        onMoveWp: () => undefined,
        onSelectWp: () => undefined,
        onClickGround: () => undefined,
        onCamera: () => undefined,
        onUserCamera: () => undefined,
      });
    } catch {
      setFailed(true);
      readyCb.current?.(false);
      return;
    }
    sceneRef.current = scene;
    const sm = newHudSmooth();
    const pp = newPosPredict();
    let ready = false;
    const setReady = (r: boolean) => {
      if (r === ready) return;
      ready = r;
      readyCb.current?.(r);
    };
    // Ready once the tiles in view have loaded, or a moment after the first
    // frame (towards the horizon tiles keep loading for a long time); until
    // then the HUD keeps its own sky and ground.
    let firstFrame = 0;
    // Elevation known under the vehicle: without it (offline, nothing cached)
    // the globe would be a flat sea-level plain, which must not pass for terrain.
    let groundKnown = false;
    const offRender = scene.widget.scene.postRender.addEventListener(() => {
      if (ready || !live.t?.has_position || !groundKnown) return;
      const now = performance.now();
      firstFrame ||= now;
      if (scene.widget.scene.globe.tilesLoaded || now - firstFrame > READY_AFTER_MS) setReady(true);
    });
    let raf = 0;
    let last = performance.now();
    let prevFrame = last;
    let frameMs = 1000 / 60;
    let frameNo = 0;
    let lastFleet = -1;
    let lastTraffic = -1;
    let groundAt = 0;
    let groundSeq = 0;
    let groundMisses = 0;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      // The screen's frame time, to draw every frame or every second one.
      frameMs += (Math.min(100, Math.max(1, now - prevFrame)) - frameMs) * 0.05;
      prevFrame = now;
      const every = Math.max(1, Math.floor(MIN_FRAME_MS / frameMs + 0.25));
      if (++frameNo % every) return;
      // Behind the HUD with nothing to draw (no position, or no ground height
      // yet): the HUD paints its own sky and ground over the scene, so skip the
      // render. Drawing the globe anyway cost a full Cesium frame at display
      // rate, all for nothing, whenever the elevation tiles can't be had
      // (offline, nothing cached). As a camera view the canvas stays visible,
      // so it keeps drawing there.
      if (!step(now) && !cam.current) return;
      // Drawn right after the camera moved, in the same frame (Cesium's own
      // loop ran before ours and showed every move a frame late).
      scene.renderFrame();
    };
    /** Moves the camera; false when there is nothing worth drawing. */
    const step = (now: number): boolean => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const t = live.t;
      if (!t?.has_position) {
        setReady(false);
        firstFrame = 0;
        pp.seeded = false;
        return false;
      }
      const app = useApp.getState();
      const sp = useSynth.getState();
      // The same glide as the HUD, so both horizons move as one.
      stepHudSmooth(sm, { roll: t.roll, pitch: t.pitch, heading: t.heading, alt: t.alt_msl, spd: 0 }, 1 - Math.exp(-dt * 18));
      let tilt = cam.current ? sp.tilt : 0;
      let stab = false;
      let yawOff = 0;
      if (!cam.current) {
        /* behind the HUD: straight ahead */
      } else if (sp.tiltSource === "servo") tilt = servoTilt(t.servo[sp.servo - 1], sp) ?? 0;
      else if (sp.tiltSource === "gimbal") {
        const g = usePayload.getState().view?.gimbals[0];
        if (g?.pitch != null) {
          tilt = g.pitch;
          yawOff = g.yaw ?? 0;
          stab = true;
        }
      }
      // Behind the HUD the pitch is remapped so the terrain horizon sits on the HUD's linear ladder.
      const ax = cameraAxes(sm.hdg, cam.current ? sm.pitch : hudPitch(sm.pitch), sm.roll, tilt, stab, yawOff);
      scene.updateVehicle(t, "", "");
      // Over a satellite link (HIGH_LATENCY2) samples are seconds apart and carry
      // no velocity: draw them as they come and start afresh when the main link is back.
      if (t.high_latency) pp.seeded = false;
      const pos = t.high_latency
        ? { lat: t.lat, lon: t.lon, alt: t.alt_msl }
        : stepPosPredict(
            pp,
            { seq: t.pos_seq ?? t.lat + t.lon, lat: t.lat, lon: t.lon, alt: t.alt_msl, vn: t.vel_n ?? 0, ve: t.vel_e ?? 0, vd: t.vel_d ?? -t.climb },
            live.at,
            now,
            dt,
          );
      scene.fpvView(pos.lat, pos.lon, pos.alt, ax.forward, ax.up, view.current.vfov);
      if (sp.traffic) {
        if (fleetLive.rev !== lastFleet) {
          lastFleet = fleetLive.rev;
          scene.updateFleet(
            useFleet.getState().vehicles,
            t.sysid,
            (v) => vehicleIconSvg(frameIcon(v.class, v.mav_type, v.vtol), vehicleColor(v.sysid), 32, app.settings.vehicleIconStyle),
            (v) => vehicleName(v.sysid),
          );
        }
        if (live.trafficRev !== lastTraffic) {
          lastTraffic = live.trafficRev;
          scene.updateTraffic(live.traffic, { show: app.settings.adsbShow, labels: app.settings.adsbLabels, selected: app.trafficSel });
        }
      } else if (lastFleet !== -2) {
        lastFleet = lastTraffic = -2;
        scene.updateFleet([], t.sysid, () => "", () => "");
        scene.updateTraffic([], { show: false, labels: false, selected: null });
      }
      // Ground under the vehicle (keeps the eye above it), now and then.
      if (now - groundAt > 1000) {
        groundAt = now;
        const my = ++groundSeq;
        void groundElevation(t.lat, t.lon).then((g) => {
          if (my !== groundSeq || scene.widget.isDestroyed()) return;
          // One missed lookup (a tile still loading as the vehicle moves on) must
          // not swap the HUD's own sky in and out: give up after a few in a row.
          groundMisses = g === null ? groundMisses + 1 : 0;
          groundKnown = g !== null || (groundKnown && groundMisses < GROUND_MISSES);
          // Meanwhile the eye keeps the last ground it knew.
          if (g !== null || !groundKnown) scene.setGroundUnderVehicle(g);
          if (!groundKnown) setReady(false);
          // Readiness is checked after a render: ask for one, or a still vehicle could wait forever.
          else if (!ready) scene.widget.scene.requestRender();
        });
      }
      return groundKnown;
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      offRender();
      readyCb.current?.(false);
      scene.destroy();
      sceneRef.current = null;
    };
  }, []);

  // Imagery follows the map settings.
  useEffect(() => {
    sceneRef.current?.setImagery(resolveMap(useApp.getState().settings, JSON.parse(importedKey)));
  }, [mapKey, importedKey, failed]);

  // Terrain from the 3D view's settings, at true height. Google's 3D tiles bill
  // a session per load, and this view comes and goes with the video: it shows
  // the terrain (and OSM buildings) only.
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || !keysLoaded) return;
    void scene.setSources({ terrain, buildings: buildings === "osm" ? "osm" : "none", exaggeration: 1, cesiumKey: keys.cesium });
  }, [terrain, buildings, keys.cesium, keysLoaded]);

  // Re-layout: Cesium reads its canvas size on the next render.
  useEffect(() => {
    sceneRef.current?.widget.scene.requestRender();
  }, [size.w, size.h, extra]);

  // The mission, as on the 3D map.
  const vHome = useVehicleHomeKey();
  const flight = useFlightKey();
  useEffect(() => {
    let gone = false;
    const timer = window.setTimeout(async () => {
      const scene = sceneRef.current;
      if (!scene) return;
      const items: MissionItem[] = p.mission ? mission : [];
      const prof: Profile | null = items.length > 1 ? await computeProfile(items, 0, groundElevation).catch(() => null) : null;
      if (!gone) scene.setMission(items, prof, [], null, 0, null);
    }, 400);
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [mission, provider, p.mission, vHome, flight]);

  if (failed) return null;
  return (
    <div ref={box} className="absolute inset-0 overflow-hidden bg-[#1c2420]" data-synth-view>
      <div ref={el} className="mvx-3d mvx-synth absolute inset-x-0 top-0" style={{ height: size.h + extra }} />
      <div ref={credits} className="mvx-3d-credits absolute end-1.5 bottom-0.5 max-w-[70%] whitespace-nowrap overflow-hidden text-end text-[8.5px] text-white/60 pointer-events-none" />
    </div>
  );
}
