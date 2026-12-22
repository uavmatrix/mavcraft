// The rest of what the 2D Fly map draws, in 3D: heading lines and the turn
// arc, the wind next to the vehicle, proximity sectors, formation slots, the
// loiter radius preview, the simulator home pin, your position with
// follow-me and antenna trackers, and balloon/rocket flights. Each feature
// lists what it wants drawn; Draw3D adds, moves or removes only what changed.
// The hidden 2D map keeps the stores fed (proximity polling, follow, flight).
import {
  ClassificationType,
  ColorMaterialProperty,
  ConstantPositionProperty,
  ConstantProperty,
  type Entity,
  HeightReference,
  HorizontalOrigin,
  Material,
  type Polyline,
  PolylineCollection,
  PolylineDashMaterialProperty,
  VerticalOrigin,
} from "@cesium/engine";
import { BoundingSphere, Cartesian2, Cartesian3, Color, PolygonHierarchy } from "@cesium/core";
import i18n from "../../i18n";
import { fleetLive, vehicleColor } from "../../lib/fleet";
import { flightDrawing, useFlight, useFlightPrefs, useLastFlight } from "../../lib/flight";
import { beamBearing, followingSysid, trackerState, useFollow } from "../../lib/follow";
import { useFormation } from "../../lib/formation";
import { destination, distBearing } from "../../lib/mapTools";
import { loiterCentre, useLoiterDraft } from "../../lib/loiterRadius";
import { hasData, sectorLevel, useProximity } from "../../lib/proximity";
import { simHeading, simHome } from "../../lib/sitl";
import { isStale } from "../../lib/staleness";
import { live, useApp } from "../../lib/store";
import { CALM_MS, fmtWindFrom, fmtWindSpeed, windOf } from "../../lib/wind";
import { LINES, lineAngles, turnRadius } from "../headingLines";
import type { HandleFn, Scene3D } from "./scene";

const FONT = "500 12px 'JetBrains Mono', ui-monospace, monospace";
const BG = new Color(0.04, 0.04, 0.04, 0.78);
const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

type LL = [number, number];
/** One thing to draw. `h` (m above sea level) puts it in the air; without it, it lies on the ground. `moving`: changed by every mouse move. */
export type Item =
  | { k: string; line: LL[]; color: string; width?: number; dash?: number; alpha?: number; h?: number; moving?: boolean }
  | { k: string; poly: LL[]; holes?: LL[][]; color: string; alpha: number; click?: string }
  | { k: string; icon: string; at: LL; size: number; label?: string; h?: number; rotation?: number; offset?: [number, number]; handle?: string };

/**
 * Keeps what is drawn in step with a list of items, by key. Lines in the air
 * are primitives moved in place (cheap every frame); the rest are entities,
 * changed in place when only their position or text moved.
 */
export class Draw3D {
  private ents = new Map<string, { e: Entity; sig: string; style: string }>();
  private air = new Map<string, { p: Polyline; sig: string; style: string }>();
  private lines: PolylineCollection;
  constructor(private scene: Scene3D) {
    this.lines = scene.widget.scene.primitives.add(new PolylineCollection());
  }

  /** Draw exactly these; true when anything changed. */
  set(items: Item[]): boolean {
    const ents = this.scene.widget.entities;
    const seen = new Set<string>();
    let changed = false;
    for (const it of items) {
      seen.add(it.k);
      // Air positions depend on the exaggeration too.
      const sig = JSON.stringify(it) + ("h" in it && it.h !== undefined ? `|${this.scene.heightKey}` : "");
      if ("line" in it && (it.h !== undefined || (it.moving && this.scene.hasGlobe))) {
        const had = this.air.get(it.k);
        if (had?.sig === sig) continue;
        changed = true;
        const style = `${it.color}|${it.width}|${it.dash}|${it.alpha}`;
        const positions = it.h === undefined ? this.scene.overGround(it.line) : it.line.map((q) => this.p(q, it.h));
        this.drop(this.ents, it.k, (v) => ents.remove(v.e));
        if (had && had.style === style) {
          had.p.positions = positions;
          had.sig = sig;
          continue;
        }
        if (had) this.lines.remove(had.p);
        const c = Color.fromCssColorString(it.color).withAlpha(it.alpha ?? 1);
        const material = it.dash ? Material.fromType("PolylineDash", { color: c, dashLength: it.dash }) : Material.fromType("Color", { color: c });
        this.air.set(it.k, { p: this.lines.add({ positions, width: it.width ?? 2, material }), sig, style });
        continue;
      }
      const had = this.ents.get(it.k);
      if (had?.sig === sig) continue;
      changed = true;
      this.drop(this.air, it.k, (v) => this.lines.remove(v.p));
      const style = styleOf(it);
      if (had && had.style === style) {
        this.move(had.e, it);
        had.sig = sig;
        continue;
      }
      if (had) ents.remove(had.e);
      const e = ents.add(this.entity(it));
      if ("icon" in it && it.handle) (e as Entity & { handle?: string }).handle = it.handle;
      if ("poly" in it && it.click) (e as Entity & { click?: string }).click = it.click;
      this.ents.set(it.k, { e, sig, style });
    }
    for (const [k, v] of this.ents)
      if (!seen.has(k)) {
        ents.remove(v.e);
        this.ents.delete(k);
        changed = true;
      }
    for (const [k, v] of this.air)
      if (!seen.has(k)) {
        this.lines.remove(v.p);
        this.air.delete(k);
        changed = true;
      }
    return changed;
  }

  remove() {
    this.set([]);
    this.scene.widget.scene.primitives.remove(this.lines);
  }

  /** It was drawn the other way until now (resting or moving). */
  private drop<T>(map: Map<string, T>, k: string, remove: (v: T) => void) {
    const had = map.get(k);
    if (!had) return;
    remove(had);
    map.delete(k);
  }

  private p(at: LL, h?: number) {
    return h === undefined ? Cartesian3.fromDegrees(at[1], at[0]) : this.scene.at(at[0], at[1], h);
  }

  private hierarchy(it: { poly: LL[]; holes?: LL[][] }) {
    return new PolygonHierarchy(
      it.poly.map((q) => this.p(q)),
      (it.holes ?? []).map((h) => new PolygonHierarchy(h.map((q) => this.p(q)))),
    );
  }

  /** Same look, new place or text. */
  private move(e: Entity, it: Item) {
    if ("line" in it) e.polyline!.positions = new ConstantProperty(it.line.map((q) => this.p(q, it.h)));
    else if ("poly" in it) e.polygon!.hierarchy = new ConstantProperty(this.hierarchy(it));
    else {
      e.position = new ConstantPositionProperty(this.p(it.at, it.h));
      if (e.billboard) e.billboard.rotation = new ConstantProperty(it.rotation ?? 0);
      if (e.label) e.label.text = new ConstantProperty(it.label ?? "");
    }
  }

  private entity(it: Item): Entity.ConstructorOptions {
    if ("line" in it) {
      const c = Color.fromCssColorString(it.color).withAlpha(it.alpha ?? 1);
      return {
        polyline: {
          positions: it.line.map((q) => this.p(q)),
          width: it.width ?? 2,
          clampToGround: true,
          material: it.dash ? new PolylineDashMaterialProperty({ color: c, dashLength: it.dash }) : new ColorMaterialProperty(c),
        },
      };
    }
    if ("poly" in it) return { polygon: { hierarchy: this.hierarchy(it), material: Color.fromCssColorString(it.color).withAlpha(it.alpha), classificationType: ClassificationType.BOTH } };
    const ground = it.h === undefined;
    return {
      position: new ConstantPositionProperty(this.p(it.at, it.h)),
      billboard: it.icon
        ? { image: it.icon, width: it.size, height: it.size, rotation: it.rotation ?? 0, heightReference: ground ? HeightReference.CLAMP_TO_GROUND : HeightReference.NONE, disableDepthTestDistance: Number.POSITIVE_INFINITY }
        : undefined,
      label: it.label
        ? {
            text: new ConstantProperty(it.label),
            font: FONT,
            showBackground: true,
            backgroundColor: BG,
            fillColor: Color.WHITE,
            pixelOffset: new Cartesian2(...(it.offset ?? [it.size / 2 + 6, 0])),
            horizontalOrigin: HorizontalOrigin.LEFT,
            verticalOrigin: VerticalOrigin.CENTER,
            heightReference: ground ? HeightReference.CLAMP_TO_GROUND : HeightReference.NONE,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          }
        : undefined,
    };
  }
}

/** What can't be changed in place: the look (and for icons, whether it has a label). */
function styleOf(it: Item): string {
  if ("line" in it) return `l|${it.color}|${it.width}|${it.dash}|${it.alpha}|${it.line.length}`;
  if ("poly" in it) return `p|${it.color}|${it.alpha}|${it.click}`;
  return `i|${it.icon}|${it.size}|${it.h === undefined}|${it.label === undefined}|${it.offset}|${it.handle}`;
}

const round = (n: number, d = 6) => Math.round(n * 10 ** d) / 10 ** d;
const circle = (lat: number, lon: number, r: number): LL[] => Array.from({ length: 49 }, (_, i) => destination(lat, lon, r, (i * 360) / 48));

const ARROW = (color: string) =>
  svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="-11 -11 22 22" width="22" height="22"><path d="M0 10V-3" stroke="${color}" stroke-width="2.4" stroke-linecap="round"/><path d="M0-10.5L-4.6-3H4.6Z" fill="${color}"/></svg>`);
const RADIUS_HANDLE = (color: string) =>
  svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><circle cx="8" cy="8" r="6" fill="${color}" stroke="#0a0a0a" stroke-width="2"/><circle cx="8" cy="8" r="2" fill="#fff"/></svg>`);
const CHEVRON = (color: string) => svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><path d="M3 12 L8 3 L13 12 L8 9.5 Z" fill="${color}" stroke="#0a0a0a" stroke-width="1"/></svg>`);
const SIM_PIN = svgUrl(
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="30" viewBox="0 0 24 30"><path d="M12 29s9-8.5 9-16A9 9 0 0 0 3 13c0 7.5 9 16 9 16z" fill="#f97316" stroke="#0a0a0a" stroke-width="1.2"/><circle cx="12" cy="12.5" r="3.4" fill="#0a0a0a"/></svg>`,
);
const YOU = svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18" width="18" height="18"><circle cx="9" cy="9" r="6.5" fill="#3d8bff" stroke="#fff" stroke-width="2.5"/></svg>`);
const TRACKER = (lost: boolean) =>
  svgUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22" width="22" height="22"><circle cx="11" cy="11" r="10" fill="#1c1c1c" stroke="${lost ? "#ef4444" : "#f97316"}" stroke-width="1.5"/><g transform="translate(4.5 4.5) scale(.54)" fill="none" stroke="#f97316" stroke-width="2.2" stroke-linecap="round"><path d="M7 21l5-10 5 10M12 11V8"/><path d="M15 4a5 5 0 0 1 3 3M16.5 1a9 9 0 0 1 5 5"/></g></svg>`,
  );
const TARGET = (landed: boolean) =>
  svgUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 26 26" fill="none" stroke="${landed ? "#22c55e" : "#22d3ee"}" stroke-width="2"><circle cx="13" cy="13" r="10" fill="rgba(10,10,10,.55)"/><circle cx="13" cy="13" r="5"/><path d="M13 1v5M13 20v5M1 13h5M20 13h5"/></svg>`,
  );
const DIAMOND = svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="rgba(10,10,10,.55)" stroke="#a78bfa" stroke-width="2"><path d="M8 2l6 6-6 6-6-6z"/></svg>`);
const LEVEL: Record<string, string> = { bad: "#ef4444", warn: "#f59e0b", ok: "#f97316" };

export function extras3d(scene: Scene3D) {
  const live3d = new Draw3D(scene);
  const slow = new Draw3D(scene);
  const render = () => scene.widget.scene.requestRender();
  let slowAt = 0;
  let slowKey = "";

  /** Metres per screen pixel at a point (the 2D map's px lengths, in 3D). */
  const mpp = (c: Cartesian3) => {
    const s = scene.widget.scene;
    return s.camera.getPixelSize(new BoundingSphere(c, 1), s.drawingBufferWidth, s.drawingBufferHeight) * (s.drawingBufferHeight / Math.max(1, s.canvas.clientHeight));
  };

  /** Things tied to the active vehicle: every frame (keys rounded so noise doesn't redraw). */
  const vehicleItems = (): Item[] => {
    const t = live.t;
    const cfg = useApp.getState().settings;
    if (!t?.has_position) return [];
    const out: Item[] = [];
    const h = t.alt_msl;
    const c = scene.at(t.lat, t.lon, h);
    const m = mpp(c);
    // Heading lines: as long on screen as on the 2D map.
    const len = Math.round(cfg.hlLength * m);
    lineAngles(t, cfg).forEach((a, i) => {
      if (a === null) return;
      const end = destination(t.lat, t.lon, len, Math.round(a));
      out.push({ k: `hl-${LINES[i].k}`, line: [[round(t.lat), round(t.lon)], [round(end[0]), round(end[1])]], color: LINES[i].color, width: 2, h: Math.round(h) });
    });
    // Turn arc: part of the circle it would fly at this speed and bank.
    const r = cfg.hlTurn ? turnRadius(t.groundspeed, t.roll) : null;
    if (r !== null && r < 50_000) {
      const side = t.roll > 0 ? 1 : -1;
      const centre = destination(t.lat, t.lon, r, t.heading + side * 90);
      const sweep = Math.min(len / r, 1.5 * Math.PI) * (180 / Math.PI);
      const from = t.heading - side * 90;
      const arc: LL[] = [];
      for (let i = 0; i <= 24; i++) {
        const p = destination(centre[0], centre[1], r, from + side * (sweep * i) / 24);
        arc.push([round(p[0]), round(p[1])]);
      }
      out.push({ k: "hl-turn", line: arc, color: LINES[0].color, width: 2, dash: 10, h: Math.round(h) });
    }
    // Wind beside the vehicle, on the side it comes from.
    const wind = windOf(t);
    if (cfg.mapWind && wind && !isStale(t, live.at, performance.now())) {
      const calm = wind.speed < CALM_MS;
      const from = Math.round(wind.from / 5) * 5;
      const at = destination(t.lat, t.lon, 42 * m, from);
      const text = calm ? i18n.t("hud.windCalm") : `${fmtWindFrom(from)} ${fmtWindSpeed(wind.speed)}`;
      const rot = -((from + 180) * Math.PI) / 180 + scene.widget.scene.camera.heading;
      out.push({ k: "wind", icon: calm ? "" : ARROW("#e5e7eb"), at: [round(at[0], 5), round(at[1], 5)], size: 20, h: Math.round(h), label: text, rotation: Math.round(rot * 50) / 50 });
    }
    // Proximity: obstacle arcs around the vehicle, turned with its heading.
    const pv = useProximity.getState().view;
    if (cfg.proximityMap && hasData(pv) && pv.sysid === t.sysid) {
      const margin = pv.avoidance.margin;
      pv.sectors.forEach((s, i) => {
        const lvl = sectorLevel(s, margin);
        if (lvl === "unknown" || lvl === "clear" || s.distance === null) return;
        const arc: LL[] = [];
        for (let j = 0; j <= 8; j++) {
          const p = destination(t.lat, t.lon, s.distance, t.heading + s.angle - s.width / 2 + (s.width * j) / 8);
          arc.push([round(p[0]), round(p[1])]);
        }
        out.push({ k: `prx-${i}`, line: arc, color: LEVEL[lvl], width: 4, h: Math.round(h) });
      });
      if (margin && margin > 0 && pv.avoidance.enabled)
        out.push({ k: "prx-margin", line: circle(round(t.lat), round(t.lon), margin).map(([a, b]) => [round(a), round(b)]), color: "#ef4444", width: 1.5, dash: 8, h: Math.round(h) });
    }
    return out;
  };

  /** Everything else, a few times a second. */
  const slowItems = (): Item[] => {
    const out: Item[] = [];
    // Formation slots.
    for (const s of useFormation.getState().list) {
      const leader = s.state === "running" ? fleetLive.vehicles.find((v) => v.sysid === s.leader && v.has_position) : undefined;
      if (!leader) continue;
      const color = vehicleColor(leader.sysid);
      for (const w of s.wingmen) {
        if (w.state === "dropped" || !w.target) continue;
        const at: LL = [round(w.target.lat), round(w.target.lon)];
        out.push({ k: `fm-l-${w.sysid}`, line: [[round(leader.lat), round(leader.lon)], at], color, width: 1.5, dash: 8, alpha: 0.6 });
        out.push({ k: `fm-r-${w.sysid}`, line: circle(at[0], at[1], 4), color, width: 2, dash: 6 });
      }
    }
    // Loiter radius preview (the flight controls' Radius popover).
    const d = useLoiterDraft.getState().draft;
    let handled = false;
    loiterAt = null;
    if (d)
      for (const sysid of d.sysids) {
        const v = fleetLive.vehicles.find((x) => x.sysid === sysid);
        if (!v?.has_position) continue;
        // Hold the centre still while its handle is dragged.
        const c = loiterDrag && loiterDrag.sysid === sysid ? loiterDrag.c : (loiterCentre(v) ?? { lat: v.lat, lon: v.lon });
        const color = vehicleColor(sysid);
        const cl: LL = [round(c.lat, 5), round(c.lon, 5)];
        out.push({ k: `lr-${sysid}`, line: circle(cl[0], cl[1], d.radius), color, width: 2.5, dash: 12 });
        // The first vehicle's circle gets the handle that drags the radius, as on the 2D map.
        if (!handled) {
          handled = true;
          loiterAt = { sysid, c: { lat: cl[0], lon: cl[1] } };
          out.push({ k: `lr-h-${sysid}`, icon: RADIUS_HANDLE(color), at: destination(cl[0], cl[1], d.radius, 90), size: 16, handle: "loiter-radius" });
        }
        const top = destination(cl[0], cl[1], d.radius, 0);
        out.push({ k: `lr-a-${sysid}`, icon: CHEVRON(color), at: top, size: 16, rotation: Math.round(((d.clockwise ? -Math.PI / 2 : Math.PI / 2) + scene.widget.scene.camera.heading) * 50) / 50, label: i18n.t("mapMenu.orbitCard.label", { r: `${Math.round(d.radius)} m` }), offset: [0, -16] });
      }
    // Simulator home pin while the Simulator drawer is open (set it from the map menu's "Simulate here").
    if (useApp.getState().drawer === "sim") {
      const h = simHome();
      const end = destination(h.lat, h.lon, 40, simHeading());
      out.push({ k: "sim-pin", icon: SIM_PIN, at: [h.lat, h.lon], size: 26, label: i18n.t("sim.pin"), offset: [16, -18] });
      out.push({ k: "sim-hdg", line: [[h.lat, h.lon], end], color: "#f97316", width: 2.5 });
    }
    // You, follow-me and antenna trackers.
    const o = useFollow.getState().o;
    const fix = o.ground.fix;
    if (fix) {
      out.push({ k: "you", icon: YOU, at: [round(fix.lat), round(fix.lon)], size: 16, label: i18n.t("follow.map.you") });
      const acc = Math.max(fix.accuracy ?? (fix.hdop ?? 1) * 2.5, 1);
      if (acc > 3) out.push({ k: "you-acc", line: circle(round(fix.lat), round(fix.lon), Math.round(acc)), color: "#3d8bff", width: 1, alpha: 0.6 });
      const sys = followingSysid(o.follow);
      const v = sys === null ? undefined : fleetLive.vehicles.find((x) => x.sysid === sys);
      if (v?.has_position) {
        out.push({ k: "leash", line: [[round(fix.lat), round(fix.lon)], [round(v.lat), round(v.lon)]], color: "#ffffff", width: 1.5, dash: 10, alpha: 0.85 });
        const tg = o.follow.target;
        if (tg) out.push({ k: "leash-spot", line: circle(round(tg.lat), round(tg.lon), 4), color: "#f97316", width: 2, dash: 6 });
      }
    }
    for (const tr of o.trackers) {
      if (!tr.hasPosition) continue;
      const state = trackerState(tr);
      out.push({ k: `trk-${tr.sysid}`, icon: TRACKER(state === "lost"), at: [tr.lat, tr.lon], size: 22 });
      const target = tr.target === null ? undefined : fleetLive.vehicles.find((x) => x.sysid === tr.target && x.has_position);
      const b = beamBearing(tr, target ?? null);
      if (b !== null && state !== "lost") {
        const reach = Math.min(Math.max(tr.distance ?? 300, 150), 3000) * 1.15;
        const wedge: LL[] = [[tr.lat, tr.lon]];
        for (let a = -7; a <= 7; a += 7 / 3) wedge.push(destination(tr.lat, tr.lon, reach, Math.round(b) + a));
        out.push({ k: `trk-b-${tr.sysid}`, poly: wedge.map(([a, c]) => [round(a, 5), round(c, 5)]), color: "#f97316", alpha: 0.16 });
      }
      if (target && state === "tracking") out.push({ k: `trk-l-${tr.sysid}`, line: [[tr.lat, tr.lon], [round(target.lat, 5), round(target.lon, 5)]], color: "#f97316", width: 1.2, dash: 6 });
    }
    // Balloon and rocket flights.
    const fd = flightDrawing(useFlight.getState().view, useLastFlight.getState().flight, useFlightPrefs.getState().showPrediction);
    if (fd.path.length > 1) out.push({ k: "fl-path", line: fd.path, color: "#22d3ee", width: 2, dash: 12 });
    if (fd.forecast) {
      if (fd.forecast.path.length > 1) out.push({ k: "fl-fc", line: fd.forecast.path, color: "#a78bfa", width: 2, dash: 4, alpha: 0.85 });
      out.push({ k: "fl-fc-land", icon: DIAMOND, at: [fd.forecast.landing.lat, fd.forecast.landing.lon], size: 16, label: fd.forecast.landing.title });
    }
    if (fd.target) {
      out.push({ k: "fl-target", icon: TARGET(fd.target.what === "landed"), at: [fd.target.lat, fd.target.lon], size: 26, label: fd.target.title });
      if (fd.target.radius > 0) out.push({ k: "fl-ring", line: circle(fd.target.lat, fd.target.lon, fd.target.radius), color: "#22d3ee", width: 1.5, alpha: 0.7 });
      if (fix) out.push({ k: "fl-leash", line: [[round(fix.lat), round(fix.lon)], [fd.target.lat, fd.target.lon]], color: "#3d8bff", width: 1.5, dash: 6 });
    }
    for (const e of fd.events) out.push({ k: `fl-ev-${e.kind}`, icon: "", at: [e.lat, e.lon], size: 0, label: e.title, offset: [0, 0] });
    return out;
  };

  // Dragging the loiter radius handle: the popover's radius follows the mouse.
  let loiterAt: { sysid: number; c: { lat: number; lon: number } } | null = null;
  let loiterDrag: { sysid: number; c: { lat: number; lon: number } } | null = null;
  const onLoiterHandle: HandleFn = (key, ev, at) => {
    if (key !== "loiter-radius") return;
    if (ev === "start") loiterDrag = loiterAt;
    else if (ev === "move" && at && loiterDrag) {
      useLoiterDraft.getState().setRadius(distBearing([loiterDrag.c.lat, loiterDrag.c.lon], [at.lat, at.lon]).dist);
      slowAt = 0;
    } else if (ev === "end" || ev === "click") loiterDrag = null;
  };
  // Listened to only while the preview is up: no picking under the mouse otherwise.
  let offHandle: (() => void) | null = null;

  const frame = () => {
    const drafting = !!useLoiterDraft.getState().draft;
    if (drafting && !offHandle) offHandle = scene.onHandle(onLoiterHandle);
    else if (!drafting && offHandle) {
      offHandle();
      offHandle = null;
      loiterDrag = null;
    }
    let changed = live3d.set(vehicleItems());
    const now = performance.now();
    if (now - slowAt > 250) {
      slowAt = now;
      const items = slowItems();
      const key = JSON.stringify(items);
      if (key !== slowKey) {
        slowKey = key;
        changed = slow.set(items) || changed;
      }
    }
    if (changed) render();
  };

  return {
    frame,
    remove: () => {
      offHandle?.();
      live3d.remove();
      slow.remove();
    },
  };
}
