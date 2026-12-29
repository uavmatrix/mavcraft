// The mission preview's camera: what the ghost vehicle's camera would see, the
// map draped over the terrain, seen from where the timeline is. A card in the
// corner of the Plan map. Lazy loaded with CesiumJS like the 3D map; the same
// terrain and imagery settings as synthetic vision (Google 3D tiles are not
// used: they bill per load).
import "@cesium/engine/Source/Widget/CesiumWidget.css";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Scene3D } from "./scene";
import type { MissionItem } from "../../lib/core";
import { resolveMap } from "../../lib/maps";
import { groundElevation, importedSets, useOffline } from "../../lib/offline";
import { useApp } from "../../lib/store";
import { loadKeys, useKeys, useMap3d } from "../../lib/map3d";
import { useVehicleHomeKey } from "../../lib/homeItem";
import { computeProfile, useFlightKey } from "../../lib/terrainProfile";
import { cameraAxes } from "../../lib/synthView";
import { usePreviewFrame } from "../../lib/missionPreview";

const W = 300;

export default function PreviewCamera({ hfov, vfov, items }: { hfov: number; vfov: number; items: MissionItem[] }) {
  const { t } = useTranslation();
  const el = useRef<HTMLDivElement>(null);
  const credits = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<Scene3D | null>(null);
  const [failed, setFailed] = useState(false);
  const terrain = useMap3d((s) => s.terrain);
  const buildings = useMap3d((s) => s.buildings);
  const keys = useKeys((s) => s.keys);
  const keysLoaded = useKeys((s) => s.loaded);
  const mapKey = useApp((s) => {
    const m = s.settings;
    return JSON.stringify([m.mapProvider, m.mapType, m.mapDark, m.mapTokens, m.mapboxAccount, m.mapboxStyle, m.customTileUrl, m.customTileAttribution]);
  });
  const importedKey = useOffline((s) => JSON.stringify(importedSets(s.sets)));
  const provider = useApp((s) => s.settings.elevationProvider);
  // The card has the picture's shape.
  const h = Math.round((W * Math.tan((vfov * Math.PI) / 360)) / Math.tan((hfov * Math.PI) / 360));
  const fovRef = useRef(vfov);
  fovRef.current = vfov;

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
      return;
    }
    sceneRef.current = scene;
    let groundKey = "";
    let groundSeq = 0;
    let dirty = true;
    const place = () => {
      const f = usePreviewFrame.getState().frame;
      if (!f || f.amsl === null) return;
      const ax = cameraAxes(f.camYaw, 0, 0, f.camPitch, true, 0);
      // Keep the eye above the ground under it.
      const k = `${f.lat.toFixed(4)},${f.lon.toFixed(4)}`;
      if (k !== groundKey) {
        groundKey = k;
        const my = ++groundSeq;
        void groundElevation(f.lat, f.lon).then((g) => {
          if (my !== groundSeq || scene.widget.isDestroyed()) return;
          scene.setGroundUnderVehicle(g);
          dirty = true;
        });
      }
      scene.fpvView(f.lat, f.lon, f.amsl, ax.forward, ax.up, fovRef.current);
    };
    const off = usePreviewFrame.subscribe((s, p) => {
      if (s.frame !== p.frame) dirty = true;
    });
    // Cesium loads tiles while it renders: place the camera again while something
    // moved or tiles are still coming in. Render every frame either way: in
    // request-render mode Cesium draws only when asked (route, imagery, buildings
    // ask too), so an idle frame costs next to nothing.
    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      if (dirty || !scene.widget.scene.globe.tilesLoaded) {
        dirty = false;
        place();
        scene.widget.scene.requestRender();
      }
      scene.renderFrame();
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      off();
      scene.destroy();
      sceneRef.current = null;
    };
  }, []);

  useEffect(() => {
    sceneRef.current?.setImagery(resolveMap(useApp.getState().settings, JSON.parse(importedKey)));
  }, [mapKey, importedKey, failed]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || !keysLoaded) return;
    void scene.setSources({ terrain, buildings: buildings === "osm" ? "osm" : "none", exaggeration: 1, cesiumKey: keys.cesium });
  }, [terrain, buildings, keys.cesium, keysLoaded]);

  // The mission's route and pins in the view.
  const vHome = useVehicleHomeKey();
  const flight = useFlightKey();
  useEffect(() => {
    let gone = false;
    const timer = window.setTimeout(async () => {
      const scene = sceneRef.current;
      if (!scene) return;
      const prof = items.length > 1 ? await computeProfile(items, 0, groundElevation).catch(() => null) : null;
      if (!gone) {
        scene.setMission(items, prof, [], null, 0, null);
      }
    }, 400);
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [items, provider, vHome, flight]);

  useEffect(() => {
    sceneRef.current?.widget.scene.requestRender();
  }, [h]);

  if (failed) return null;
  return (
    <div className="absolute end-[calc(var(--rail-w)+60px)] bottom-[76px] z-600 rounded border border-line bg-[#1c2420] shadow-lg overflow-hidden" style={{ width: W, height: h + 18 }} data-preview-camera>
      <div className="h-[18px] px-1.5 flex items-center text-[10px] text-muted bg-panel/95 border-b border-line">{t("preview.cameraTitle", { h: Math.round(hfov), v: Math.round(vfov) })}</div>
      <div className="relative" style={{ height: h }}>
        <div ref={el} className="mvx-3d mvx-synth absolute inset-0" />
        <div ref={credits} className="mvx-3d-credits absolute end-1 bottom-0 max-w-[90%] whitespace-nowrap overflow-hidden text-end text-[8px] text-white/60 pointer-events-none" />
      </div>
    </div>
  );
}
