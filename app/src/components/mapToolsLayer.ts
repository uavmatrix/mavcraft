// What the map's right-click tools draw: points of interest, the distance
// measure, camera footprints, the fence ring and the spot found from a video. Driven from the map's
// animation loop like the rest of the map, so telemetry never renders React.
import L from "leaflet";
import { invoke } from "../lib/vehicleInvoke";
import i18n from "../i18n";
import { inTauri } from "../lib/core";
import { fmtDist } from "../lib/fleetPlan";
import { wrapLon } from "../lib/simHome";
import { distBearing, fenceRadius, footprint, mapRoiCommand, useMapTools, type MapMenuAt } from "../lib/mapTools";
import { live, useApp } from "../lib/store";
import { orbitLayer } from "./orbitLayer";
import { VIDEO_SPOT_SVG, videoSpotLabel } from "../lib/videoPoint";

const poiIcon = (name: string) =>
  L.divIcon({
    className: "",
    html: `<div class="mvx-poi"><svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 2C8 2 5 5 5 9c0 5 7 13 7 13s7-8 7-13c0-4-3-7-7-7z" fill="#22d3ee" stroke="#0a0a0a" stroke-width="1.6"/><circle cx="12" cy="9" r="2.6" fill="#0a0a0a"/></svg><span>${escape(name)}</span></div>`,
    iconSize: [18, 18],
    iconAnchor: [9, 18],
  });

const videoSpotIcon = L.divIcon({ className: "", html: `<div data-video-spot>${VIDEO_SPOT_SVG}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] });

/** Attach the tools layer; `frame` runs every animation frame. */
export function mapToolsLayer(map: L.Map, openMenu: (at: MapMenuAt) => void) {
  const group = L.layerGroup().addTo(map);
  const orbits = orbitLayer(map);
  const poiLayer = L.layerGroup().addTo(group);
  const stamps = L.layerGroup().addTo(group);
  const liveFoot = L.polygon([], { color: "#22d3ee", weight: 1.5, opacity: 0.9, fillOpacity: 0.08, interactive: false });
  const fenceRing = L.circle([0, 0], { radius: 1, color: "#ef4444", weight: 1.5, dashArray: "6 5", fill: false, interactive: false });
  const measureLine = L.polyline([], { color: "#fde047", weight: 2, dashArray: "5 4", interactive: false });
  const measureTip = L.tooltip({ permanent: true, direction: "right", offset: [10, 0], className: "mvx-measure" });
  let measureEnd: L.LatLng | null = null;
  let measureFixed = false;

  // Right-click anywhere on the map opens the menu there.
  const onContext = (e: L.LeafletMouseEvent) => {
    L.DomEvent.preventDefault(e.originalEvent);
    openMenu({ x: e.originalEvent.clientX, y: e.originalEvent.clientY, lat: e.latlng.lat, lon: wrapLon(e.latlng.lng) });
  };
  map.on("contextmenu", onContext);

  // POIs: redraw when the list changes.
  const drawPois = () => {
    poiLayer.clearLayers();
    for (const p of useMapTools.getState().pois) {
      const m = L.marker([p.lat, p.lon], { icon: poiIcon(p.name), keyboard: false, zIndexOffset: 400 });
      m.bindTooltip(`${escape(p.name)}<br><span class="num">${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}</span>`, { direction: "top", offset: [0, -16] });
      m.on("contextmenu", onContext);
      poiLayer.addLayer(m);
    }
  };
  drawPois();

  // Stamps: one footprint per picture.
  const drawStamps = () => {
    stamps.clearLayers();
    const s = useMapTools.getState();
    if (!s.footprint) return;
    for (const f of s.footprints) stamps.addLayer(L.polygon(f, { color: "#22d3ee", weight: 1, opacity: 0.55, fillOpacity: 0.12, interactive: false }));
  };
  drawStamps();

  // The spot found from a video, with a ring for how far 1° of gimbal error moves it.
  const spotLayer = L.layerGroup().addTo(group);
  const drawSpot = () => {
    spotLayer.clearLayers();
    const v = useMapTools.getState().videoSpot;
    if (!v) return;
    if (v.spread !== null && v.spread > 0.5)
      spotLayer.addLayer(L.circle([v.lat, v.lon], { radius: v.spread, color: "#f97316", weight: 1, dashArray: "4 4", fillOpacity: 0.06, interactive: false }));
    const m = L.marker([v.lat, v.lon], { icon: videoSpotIcon, keyboard: false, zIndexOffset: 500 });
    m.bindTooltip(escape(videoSpotLabel(v)).replace("\n", "<br>"), { direction: "top", offset: [0, -10] });
    m.on("contextmenu", (e: L.LeafletMouseEvent) => {
      L.DomEvent.stop(e);
      L.DomEvent.preventDefault(e.originalEvent);
      openMenu({ x: e.originalEvent.clientX, y: e.originalEvent.clientY, lat: v.lat, lon: v.lon, amsl: v.amsl, video: { spread: v.spread, dist: v.dist } });
    });
    spotLayer.addLayer(m);
  };
  drawSpot();

  const unsub = useMapTools.subscribe((s, prev) => {
    if (s.videoSpot !== prev.videoSpot) drawSpot();
    if (s.pois !== prev.pois) drawPois();
    if (s.footprints !== prev.footprints || s.footprint !== prev.footprint) drawStamps();
    if (s.roiPick !== prev.roiPick && !s.measureFrom) map.getContainer().style.cursor = s.roiPick ? "crosshair" : "";
    if (s.measureFrom !== prev.measureFrom) {
      measureEnd = null;
      measureFixed = false;
      if (!s.measureFrom) {
        measureLine.remove();
        measureTip.remove();
        map.getContainer().style.cursor = "";
      } else {
        measureLine.setLatLngs([s.measureFrom, s.measureFrom]).addTo(group);
        map.getContainer().style.cursor = "crosshair";
      }
    }
  });

  // Asked for a point before this map was here (it moved to its own window or back).
  if (useMapTools.getState().roiPick) map.getContainer().style.cursor = "crosshair";

  // Measuring: the line follows the mouse; a click fixes the end, the next clears it.
  const updateMeasure = () => {
    const from = useMapTools.getState().measureFrom;
    if (!from || !measureEnd) return;
    measureLine.setLatLngs([from, measureEnd]);
    const { dist, brg } = distBearing(from, [measureEnd.lat, measureEnd.lng]);
    measureTip.setLatLng(measureEnd).setContent(`<b>${fmtDist(dist)}</b> · ${Math.round(brg)}°${measureFixed ? "" : `<br><span>${escape(i18n.t("mapMenu.measureClick"))}</span>`}`);
    if (!map.hasLayer(measureTip)) measureTip.addTo(map);
  };
  const onMove = (e: L.LeafletMouseEvent) => {
    if (!useMapTools.getState().measureFrom || measureFixed) return;
    measureEnd = e.latlng;
    updateMeasure();
  };
  const onClick = (e: L.LeafletMouseEvent) => {
    const s = useMapTools.getState();
    // A click a tool takes is marked, so the Plan map adds no waypoint for it.
    if (s.roiPick || s.measureFrom) (e.originalEvent as MouseEvent & { mvxTool?: boolean }).mvxTool = true;
    // Picking a point for the camera (payload panel): this click is it.
    if (s.roiPick) {
      s.set({ roiPick: false });
      void mapRoiCommand({ lat: e.latlng.lat, lon: wrapLon(e.latlng.lng) });
      return;
    }
    if (!s.measureFrom) return;
    if (measureFixed) {
      s.set({ measureFrom: null });
      return;
    }
    measureEnd = e.latlng;
    measureFixed = true;
    updateMeasure();
    map.getContainer().style.cursor = "";
  };
  map.on("mousemove", onMove);
  map.on("click", onClick);

  // Pictures the vehicle reports (ArduPilot CAMERA_FEEDBACK) leave a footprint.
  let lastImg: number | null = null;
  const poll = window.setInterval(async () => {
    const s = useMapTools.getState();
    if (!s.footprint || !inTauri) return;
    const keys = ["CAMERA_FEEDBACK.img_idx", "CAMERA_FEEDBACK.lat", "CAMERA_FEEDBACK.lng", "CAMERA_FEEDBACK.alt_rel", "CAMERA_FEEDBACK.yaw"];
    const v = await invoke<(number | null)[]>("mav_values", { keys }).catch(() => null);
    if (!v || v[0] === null || v[1] === null || v[2] === null) return;
    if (lastImg === null) {
      lastImg = v[0];
      return;
    }
    if (v[0] === lastImg) return;
    lastImg = v[0];
    const f = footprint(v[1] / 1e7, v[2] / 1e7, v[3] ?? live.t?.alt_rel ?? 0, v[4] ?? live.t?.heading ?? 0, s.hfov, s.vfov);
    // The Plan map and the map window both see the picture taken: one footprint.
    if (s.footprints.slice(-5).some((o) => String(o) === String(f))) return;
    s.set({ footprints: [...s.footprints.slice(-499), f] });
  }, 1000);

  let footKey = "";
  let fenceKey = "";
  const frame = () => {
    orbits.frame();
    const s = useMapTools.getState();
    const tel = live.t;
    // Live footprint under the active vehicle.
    if (s.footprint && tel?.has_position && tel.alt_rel > 0.5) {
      const key = `${tel.lat.toFixed(7)},${tel.lon.toFixed(7)},${tel.alt_rel.toFixed(1)},${Math.round(tel.heading)},${s.hfov},${s.vfov}`;
      if (key !== footKey) {
        footKey = key;
        liveFoot.setLatLngs(footprint(tel.lat, tel.lon, tel.alt_rel, tel.heading, s.hfov, s.vfov));
      }
      if (!group.hasLayer(liveFoot)) group.addLayer(liveFoot);
    } else if (group.hasLayer(liveFoot)) {
      group.removeLayer(liveFoot);
      footKey = "";
    }
    // Fence ring around home.
    const r = s.fence ? fenceRadius(useApp.getState().params) : null;
    if (r && tel?.has_home) {
      const key = `${tel.home_lat},${tel.home_lon},${r}`;
      if (key !== fenceKey) {
        fenceKey = key;
        fenceRing.setLatLng([tel.home_lat, tel.home_lon]).setRadius(r);
      }
      if (!group.hasLayer(fenceRing)) group.addLayer(fenceRing);
    } else if (group.hasLayer(fenceRing)) {
      group.removeLayer(fenceRing);
      fenceKey = "";
    }
  };

  return {
    frame,
    remove: () => {
      unsub();
      window.clearInterval(poll);
      map.off("contextmenu", onContext);
      map.off("mousemove", onMove);
      map.off("click", onClick);
      measureTip.remove();
      orbits.remove();
      group.remove();
    },
  };
}

function escape(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}
