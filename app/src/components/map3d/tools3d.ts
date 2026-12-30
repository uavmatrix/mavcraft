// The Fly map's right-click tools in 3D: points of interest, the distance
// measure, the Orbit here circle and orbits being flown, the fence ring
// around home, camera footprints and the spot found from a video. Same state as the 2D map (useMapTools),
// drawn draped on the ground and buildings. The 2D map keeps running hidden
// underneath and does the bookkeeping (footprint polling, ending orbits).
import { ClassificationType, ColorMaterialProperty, ConstantPositionProperty, ConstantProperty, type Entity, HeightReference, HorizontalOrigin, LabelStyle, PolylineDashMaterialProperty, VerticalOrigin } from "@cesium/engine";
import { Cartesian2, Cartesian3, Color, Math as CMath, PolygonHierarchy } from "@cesium/core";
import i18n from "../../i18n";
import { fmtDist } from "../../lib/fleetPlan";
import { useFleet, vehicleColor } from "../../lib/fleet";
import { adjustOrbit, clampRadius, destination, distBearing, fenceRadius, footprint, mapRoiCommand, useMapTools, type MapMenuAt } from "../../lib/mapTools";
import { VIDEO_SPOT_SVG, videoSpotLabel } from "../../lib/videoPoint";
import { live, useApp } from "../../lib/store";
import type { GroundPick, Scene3D } from "./scene";

const CYAN = Color.fromCssColorString("#22d3ee");
const RED = Color.fromCssColorString("#ef4444");
const YELLOW = Color.fromCssColorString("#fde047");
const DRAFT = "#f97316";
const FONT = "500 12px 'JetBrains Mono', ui-monospace, monospace";
const BG = new Color(0.04, 0.04, 0.04, 0.78);

const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
const POI_PIN = svgUrl(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path d="M12 2C8 2 5 5 5 9c0 5 7 13 7 13s7-8 7-13c0-4-3-7-7-7z" fill="#22d3ee" stroke="#0a0a0a" stroke-width="1.6"/><circle cx="12" cy="9" r="2.6" fill="#0a0a0a"/></svg>`,
);
const dot = (color: string) => svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10"><circle cx="5" cy="5" r="3.5" fill="${color}" stroke="#0a0a0a" stroke-width="1"/></svg>`);
const HANDLE = (color: string) => svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><circle cx="8" cy="8" r="6" fill="${color}" stroke="#0a0a0a" stroke-width="2"/><circle cx="8" cy="8" r="2" fill="#fff"/></svg>`);
/** Where the radius handle sits on the circle (degrees from north), as on the 2D map. */
const HANDLE_BRG = 90;
const arrow = (color: string) =>
  svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><path d="M3 12 L8 3 L13 12 L8 9.5 Z" fill="${color}" stroke="#0a0a0a" stroke-width="1"/></svg>`);

/** Points of a circle on the ground, closed. */
export function ringPoints(lat: number, lon: number, radius: number, n = 72): Cartesian3[] {
  const out: Cartesian3[] = [];
  for (let i = 0; i <= n; i++) {
    const [la, lo] = destination(lat, lon, radius, (i * 360) / n);
    out.push(Cartesian3.fromDegrees(lo, la));
  }
  return out;
}

const ground = (lat: number, lon: number) => Cartesian3.fromDegrees(lon, lat);

/** A circle draped on the ground with its centre and a direction arrow on top (north). */
class Ring {
  private line: Entity;
  private centre: Entity;
  private arrow: Entity;
  private handle: Entity;
  private key = "";
  /** The handle is being dragged: the circle follows the mouse, not the state. */
  dragging = false;
  centre0: [number, number] = [0, 0];
  private cw = true;
  private heading = NaN;
  constructor(
    private scene: Scene3D,
    color: string,
    dashed: boolean,
    handleKey: string,
  ) {
    const c = Color.fromCssColorString(color);
    const ents = scene.widget.entities;
    this.line = ents.add({
      show: false,
      polyline: { positions: [], width: 2.5, clampToGround: true, classificationType: ClassificationType.BOTH, material: dashed ? new PolylineDashMaterialProperty({ color: c, dashLength: 14 }) : new ColorMaterialProperty(c) },
    });
    this.centre = ents.add({ show: false, position: Cartesian3.ZERO, billboard: { image: dot(color), width: 10, height: 10, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY } });
    this.arrow = ents.add({
      show: false,
      position: Cartesian3.ZERO,
      billboard: { image: arrow(color), width: 16, height: 16, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
      label: { text: "", font: FONT, showBackground: true, backgroundColor: BG, fillColor: Color.WHITE, pixelOffset: new Cartesian2(0, -14), verticalOrigin: VerticalOrigin.BOTTOM, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
    });
    // On the circle, east of the centre: drag it to change the radius, as on the 2D map.
    this.handle = ents.add({ show: false, position: Cartesian3.ZERO, billboard: { image: HANDLE(color), width: 16, height: 16, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY } });
    (this.handle as Entity & { handle?: string }).handle = handleKey;
  }

  get shown() {
    return this.key !== "";
  }

  /** Radius for a point dragged to, from the centre. */
  radiusTo(at: GroundPick) {
    return clampRadius(distBearing(this.centre0, [at.lat, at.lon]).dist);
  }

  /** Whether the next show() should draw even if nothing changed (a drag was refused). */
  reset() {
    this.key = "";
  }

  show(lat: number, lon: number, radius: number, cw: boolean, force = false) {
    if (this.dragging && !force) return false;
    const key = `${lat},${lon},${radius},${cw}`;
    if (key === this.key) return false;
    this.key = key;
    this.line.polyline!.positions = new ConstantProperty(ringPoints(lat, lon, radius));
    this.centre.position = new ConstantPositionProperty(ground(lat, lon));
    const [la, lo] = destination(lat, lon, radius, 0);
    this.arrow.position = new ConstantPositionProperty(ground(la, lo));
    const [hla, hlo] = destination(lat, lon, radius, HANDLE_BRG);
    this.handle.position = new ConstantPositionProperty(ground(hla, hlo));
    this.centre0 = [lat, lon];
    this.cw = cw;
    this.heading = NaN;
    this.arrow.label!.text = new ConstantProperty(i18n.t("mapMenu.orbitCard.label", { r: fmtDist(radius) }));
    this.line.show = this.centre.show = this.arrow.show = this.handle.show = true;
    return true;
  }

  /** Billboards turn with the screen: keep the arrow along the circle as the camera turns. */
  turn(cameraHeading: number) {
    if (!this.key || cameraHeading === this.heading) return false;
    this.heading = cameraHeading;
    // Clockwise flies east (90°) over the north point, anticlockwise west.
    this.arrow.billboard!.rotation = new ConstantProperty(-CMath.toRadians(this.cw ? 90 : 270) + cameraHeading);
    return true;
  }

  hide() {
    if (!this.key) return false;
    this.key = "";
    this.dragging = false;
    this.line.show = this.centre.show = this.arrow.show = this.handle.show = false;
    return true;
  }

  remove() {
    const ents = this.scene.widget.entities;
    ents.remove(this.line);
    ents.remove(this.centre);
    ents.remove(this.arrow);
    ents.remove(this.handle);
  }
}

export function tools3d(scene: Scene3D) {
  const ents = scene.widget.entities;
  const render = () => scene.widget.scene.requestRender();
  let pois: Entity[] = [];
  let stamps: Entity[] = [];
  const liveFoot = ents.add({ show: false, polygon: { hierarchy: [], material: CYAN.withAlpha(0.12), classificationType: ClassificationType.BOTH } });
  const liveFootLine = ents.add({ show: false, polyline: { positions: [], width: 1.5, clampToGround: true, material: new ColorMaterialProperty(CYAN.withAlpha(0.9)) } });
  const fence = ents.add({ show: false, polyline: { positions: [], width: 2, clampToGround: true, material: new PolylineDashMaterialProperty({ color: RED, dashLength: 12 }) } });
  const measure = ents.add({ show: false, polyline: { positions: [], width: 2.5, clampToGround: true, material: new PolylineDashMaterialProperty({ color: YELLOW, dashLength: 10 }) } });
  const measureTip = ents.add({
    show: false,
    position: Cartesian3.ZERO,
    label: {
      text: "",
      font: FONT,
      showBackground: true,
      backgroundColor: BG,
      fillColor: Color.WHITE,
      pixelOffset: new Cartesian2(12, 0),
      horizontalOrigin: HorizontalOrigin.LEFT,
      verticalOrigin: VerticalOrigin.CENTER,
      style: LabelStyle.FILL,
      heightReference: HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });
  // The spot found from a video, and how far 1° of gimbal error moves it.
  const spot = ents.add({
    show: false,
    position: Cartesian3.ZERO,
    billboard: { image: svgUrl(VIDEO_SPOT_SVG), width: 22, height: 22, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
    label: {
      text: "",
      font: FONT,
      showBackground: true,
      backgroundColor: BG,
      fillColor: Color.WHITE,
      pixelOffset: new Cartesian2(16, 0),
      horizontalOrigin: HorizontalOrigin.LEFT,
      verticalOrigin: VerticalOrigin.CENTER,
      heightReference: HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });
  const spotRing = ents.add({ show: false, polyline: { positions: [], width: 1.5, clampToGround: true, material: new PolylineDashMaterialProperty({ color: Color.fromCssColorString(DRAFT), dashLength: 8 }) } });
  const drawSpot = () => {
    const v = useMapTools.getState().videoSpot;
    spot.show = spotRing.show = false;
    if (v) {
      spot.position = new ConstantPositionProperty(ground(v.lat, v.lon));
      spot.label!.text = new ConstantProperty(videoSpotLabel(v));
      spot.show = true;
      if (v.spread !== null && v.spread > 0.5) {
        spotRing.polyline!.positions = new ConstantProperty(ringPoints(v.lat, v.lon, v.spread));
        spotRing.show = true;
      }
    }
    render();
  };
  /** The map menu for a right-click on the video spot (within 14 px of it), else null. */
  const menuAt = (x: number, y: number): MapMenuAt | null => {
    const v = useMapTools.getState().videoSpot;
    if (!v || !spot.show) return null;
    const sc = scene.widget.scene;
    const c = sc.cartesianToCanvasCoordinates(sc.clampToHeight?.(ground(v.lat, v.lon)) ?? ground(v.lat, v.lon));
    if (!c) return null;
    const r = sc.canvas.getBoundingClientRect();
    if (Math.hypot(r.left + c.x - x, r.top + c.y - y) > 14) return null;
    return { x, y, lat: v.lat, lon: v.lon, amsl: v.amsl, video: { spread: v.spread, dist: v.dist } };
  };
  const draft = new Ring(scene, DRAFT, true, "orbit-draft");
  const rings = new Map<number, Ring>();
  // Dragging a radius handle: the draft sets the card's radius as it goes; a
  // flown orbit asks about the new radius on release, then sends it (2D does the same).
  const lastDrag = new Map<number, number>();
  const onHandle = (key: string, ev: "start" | "move" | "end" | "click" | "menu", at: GroundPick | null) => {
    if (!key.startsWith("orbit-")) return;
    const sysid = key === "orbit-draft" ? null : Number(key.slice(6));
    const ring = sysid === null ? draft : rings.get(sysid);
    if (!ring) return;
    if (ev === "start") ring.dragging = true;
    else if (ev === "move" && at) {
      const r = ring.radiusTo(at);
      const [la, lo] = ring.centre0;
      if (sysid === null) {
        const s = useMapTools.getState();
        s.set({ orbitRadius: r });
        ring.show(la, lo, r, s.orbitCw, true);
      } else {
        lastDrag.set(sysid, r);
        ring.show(la, lo, r, useFleet.getState().orbits[sysid]?.clockwise ?? true, true);
      }
      render();
    } else if (ev === "end" || ev === "click") {
      ring.dragging = false;
      if (sysid === null || ev === "click") return;
      const o = useFleet.getState().orbits[sysid];
      if (!o) return;
      const want = lastDrag.get(sysid);
      lastDrag.delete(sysid);
      if (want === undefined || want === o.radius) {
        ring.reset();
        return;
      }
      void adjustOrbit(sysid, want).then(() => {
        // Said no (or nothing to send): back to the radius it flies; else the new one comes from the store.
        ring.reset();
        render();
      });
    }
  };
  let offHandle: (() => void) | null = null;
  let measureEnd: [number, number] | null = null;
  let measureFixed = false;

  const drawPois = () => {
    for (const e of pois) ents.remove(e);
    pois = useMapTools.getState().pois.map((p) =>
      ents.add({
        position: ground(p.lat, p.lon),
        billboard: { image: POI_PIN, width: 22, height: 22, verticalOrigin: VerticalOrigin.BOTTOM, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: {
          text: p.name,
          font: FONT,
          showBackground: true,
          backgroundColor: BG,
          fillColor: Color.WHITE,
          pixelOffset: new Cartesian2(14, -12),
          horizontalOrigin: HorizontalOrigin.LEFT,
          verticalOrigin: VerticalOrigin.CENTER,
          heightReference: HeightReference.CLAMP_TO_GROUND,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      }),
    );
    render();
  };
  const drawStamps = () => {
    for (const e of stamps) ents.remove(e);
    const s = useMapTools.getState();
    stamps = s.footprint
      ? s.footprints.map((f) =>
          ents.add({ polygon: { hierarchy: f.map(([la, lo]) => ground(la, lo)), material: CYAN.withAlpha(0.14), classificationType: ClassificationType.BOTH } }),
        )
      : [];
    render();
  };
  const drawMeasure = () => {
    const from = useMapTools.getState().measureFrom;
    if (!from || !measureEnd) {
      measure.show = measureTip.show = false;
      render();
      return;
    }
    measure.polyline!.positions = new ConstantProperty([ground(from[0], from[1]), ground(measureEnd[0], measureEnd[1])]);
    const { dist, brg } = distBearing(from, measureEnd);
    measureTip.position = new ConstantPositionProperty(ground(measureEnd[0], measureEnd[1]));
    measureTip.label!.text = new ConstantProperty(`${fmtDist(dist)} · ${Math.round(brg)}°${measureFixed ? "" : `\n${i18n.t("mapMenu.measureClick")}`}`);
    measure.show = measureTip.show = true;
    render();
  };
  const cursor = () => {
    const s = useMapTools.getState();
    scene.widget.scene.canvas.style.cursor = (s.measureFrom && !measureFixed) || s.roiPick ? "crosshair" : "";
  };
  drawPois();
  drawStamps();
  drawSpot();
  cursor();

  const unsub = useMapTools.subscribe((s, prev) => {
    if (s.videoSpot !== prev.videoSpot) drawSpot();
    if (s.pois !== prev.pois) drawPois();
    if (s.footprints !== prev.footprints || s.footprint !== prev.footprint) drawStamps();
    if (s.measureFrom !== prev.measureFrom) {
      measureEnd = s.measureFrom;
      measureFixed = false;
      drawMeasure();
    }
    if (s.measureFrom !== prev.measureFrom || s.roiPick !== prev.roiPick) cursor();
  });

  /** Mouse over the scene: the measure line follows it. */
  const hover = (pick: () => GroundPick | null) => {
    if (!useMapTools.getState().measureFrom || measureFixed) return;
    const p = pick();
    if (!p) return;
    measureEnd = [p.lat, p.lon];
    drawMeasure();
  };

  /** Left click on the scene: pick a camera point, or fix/clear the measure. True when a tool took it. */
  const click = (at: { lat: number; lon: number }): boolean => {
    const s = useMapTools.getState();
    if (s.roiPick) {
      s.set({ roiPick: false });
      void mapRoiCommand({ lat: at.lat, lon: at.lon });
      return true;
    }
    if (!s.measureFrom) return false;
    if (measureFixed) {
      s.set({ measureFrom: null });
      return true;
    }
    measureEnd = [at.lat, at.lon];
    measureFixed = true;
    drawMeasure();
    cursor();
    return true;
  };

  let footKey = "";
  let fenceKey = "";
  const frame = () => {
    let changed = false;
    const s = useMapTools.getState();
    const tel = live.t;
    // Orbit here (being set up) and orbits being flown; the 2D map ends them.
    changed = (s.orbitAt ? draft.show(s.orbitAt.lat, s.orbitAt.lon, clampRadius(s.orbitRadius), s.orbitCw) : draft.hide()) || changed;
    const orbits = useFleet.getState().orbits;
    for (const [key, o] of Object.entries(orbits)) {
      const sysid = Number(key);
      let ring = rings.get(sysid);
      if (!ring) rings.set(sysid, (ring = new Ring(scene, vehicleColor(sysid), false, `orbit-${sysid}`)));
      changed = ring.show(o.lat, o.lon, o.radius, o.clockwise) || changed;
    }
    // Handles only take the mouse while a circle is shown: no picking under the cursor otherwise.
    const anyRing = draft.shown || [...rings.values()].some((r) => r.shown);
    if (anyRing && !offHandle) offHandle = scene.onHandle(onHandle);
    else if (!anyRing && offHandle) {
      offHandle();
      offHandle = null;
    }
    const hdg = scene.widget.scene.camera.heading;
    changed = draft.turn(hdg) || changed;
    for (const ring of rings.values()) changed = ring.turn(hdg) || changed;
    for (const [sysid, ring] of rings)
      if (!orbits[sysid]) {
        ring.remove();
        rings.delete(sysid);
        changed = true;
      }
    // Live footprint under the active vehicle.
    if (s.footprint && tel?.has_position && tel.alt_rel > 0.5) {
      const key = `${tel.lat.toFixed(7)},${tel.lon.toFixed(7)},${tel.alt_rel.toFixed(1)},${Math.round(tel.heading)},${s.hfov},${s.vfov}`;
      if (key !== footKey) {
        footKey = key;
        const pts = footprint(tel.lat, tel.lon, tel.alt_rel, tel.heading, s.hfov, s.vfov).map(([la, lo]) => ground(la, lo));
        liveFoot.polygon!.hierarchy = new ConstantProperty(new PolygonHierarchy(pts));
        liveFootLine.polyline!.positions = new ConstantProperty([...pts, pts[0]]);
        liveFoot.show = liveFootLine.show = true;
        changed = true;
      }
    } else if (footKey) {
      footKey = "";
      liveFoot.show = liveFootLine.show = false;
      changed = true;
    }
    // Fence ring around home.
    const r = s.fence ? fenceRadius(useApp.getState().params) : null;
    if (r && tel?.has_home) {
      const key = `${tel.home_lat},${tel.home_lon},${r}`;
      if (key !== fenceKey) {
        fenceKey = key;
        fence.polyline!.positions = new ConstantProperty(ringPoints(tel.home_lat, tel.home_lon, r));
        fence.show = true;
        changed = true;
      }
    } else if (fenceKey) {
      fenceKey = "";
      fence.show = false;
      changed = true;
    }
    if (changed) render();
  };

  return {
    menuAt,
    hover,
    click,
    frame,
    remove: () => {
      unsub();
      offHandle?.();
      // The scene (and its entities) goes with the view.
    },
  };
}
