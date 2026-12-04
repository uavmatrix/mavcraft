// ADS-B traffic on the map: one canvas for every aircraft, so hundreds of
// targets cost a few milliseconds per update instead of hundreds of DOM
// markers. The canvas sits in its own pane (above routes, below the vehicle and
// waypoints), moves with the map while dragging, and is redrawn only when new
// traffic arrives or a pan or zoom ends.
import L from "leaflet";
import i18n from "../i18n";
import type { TrafficTarget } from "../lib/core";
import { fmtDistance } from "../lib/geo";
import { live } from "../lib/store";
import { GROUND_COLOR, THREAT_COLOR, ageAlpha, fmtRelAlt, targetDetail, targetName } from "../lib/traffic";

// Plane pointing up (north), about 22 px long, centred on 0,0.
const PLANE = new Path2D("M0 -11 L1.6 -7 L1.6 -2.5 L10 2.5 L10 4.6 L1.6 2.3 L1.4 7.5 L4 9.6 L4 11 L0 10 L-4 11 L-4 9.6 L-1.4 7.5 L-1.6 2.3 L-10 4.6 L-10 2.5 L-1.6 -2.5 L-1.6 -7 Z");
// Helicopter: body, tail and the rotor disc.
const HELI_BODY = new Path2D("M0 -6 C3 -6 3.6 -2 3.4 1 C3.2 3.6 1.6 5 0.9 5 L0.7 11 L2.6 11.6 L2.6 12.8 L-2.6 12.8 L-2.6 11.6 L-0.7 11 L-0.9 5 C-1.6 5 -3.2 3.6 -3.4 1 C-3.6 -2 -3 -6 0 -6 Z");
const ROTOR_R = 8.5;

/** Labels are drawn for every target while this few are on screen, else threats only (or zoomed in). */
const LABEL_MAX = 120;
const LABEL_ZOOM = 11;
/** How far ahead the velocity leader of a threat points, s. */
const LEADER_S = 30;
const PAD = 0.3;

export interface TrafficOptions {
  show: boolean;
  labels: boolean;
}

interface Hit {
  x: number;
  y: number;
  t: TrafficTarget;
}

/** Add the traffic layer to `map`. Returns a function that updates options and one that removes it. */
export function addTrafficLayer(map: L.Map, opts: TrafficOptions) {
  const pane = map.getPane("mvx-traffic") ?? map.createPane("mvx-traffic");
  pane.style.zIndex = "450";
  pane.style.pointerEvents = "none";
  const canvas = L.DomUtil.create("canvas", "", pane);
  canvas.style.position = "absolute";
  const ctx = canvas.getContext("2d")!;
  const tip = L.DomUtil.create("div", "mvx-traffic-tip", map.getContainer());
  tip.style.display = "none";

  let origin = L.point(0, 0);
  let w = 0;
  let h = 0;
  let hits: Hit[] = [];
  let drawnRev = -1;
  let hover: string | null = null;
  let raf = 0;

  const reset = () => {
    const size = map.getSize();
    const pad = size.multiplyBy(PAD).round();
    origin = map.containerPointToLayerPoint(pad.multiplyBy(-1)).round();
    w = size.x + pad.x * 2;
    h = size.y + pad.y * 2;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }
    L.DomUtil.setPosition(canvas, origin);
    canvas.style.visibility = "";
    draw();
  };

  const draw = () => {
    drawnRev = live.trafficRev;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    hits = [];
    if (!opts.show) return;
    const targets = live.traffic;
    const zoom = map.getZoom();
    // First pass: project and cull, so the label rule knows how many are visible.
    const vis: Hit[] = [];
    for (const t of targets) {
      const p = map.latLngToLayerPoint([t.lat, t.lon]);
      const x = p.x - origin.x;
      const y = p.y - origin.y;
      if (x < -30 || y < -30 || x > w + 30 || y > h + 30) continue;
      vis.push({ x, y, t });
    }
    const labelAll = opts.labels && (vis.length <= LABEL_MAX || zoom >= LABEL_ZOOM);
    const mpp = metresPerPixel(map);
    ctx.lineJoin = "round";
    for (const v of vis) {
      const t = v.t;
      const color = t.on_ground ? GROUND_COLOR : THREAT_COLOR[t.threat];
      const a = ageAlpha(t.age_ms);
      const threat = t.threat !== "none";
      ctx.globalAlpha = a;
      // Leader: where a threat will be in 30 s.
      if (threat && t.track !== null && t.speed && mpp > 0) {
        const len = (t.speed * LEADER_S) / mpp;
        const r = (t.track * Math.PI) / 180;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(v.x, v.y);
        ctx.lineTo(v.x + Math.sin(r) * len, v.y - Math.cos(r) * len);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.save();
      ctx.translate(v.x, v.y);
      const s = t.on_ground ? 0.7 : threat ? 1.15 : 0.9;
      ctx.scale(s, s);
      if (threat) {
        // Halo so a threat stands out in a crowd.
        ctx.beginPath();
        ctx.arc(0, 0, 15, 0, Math.PI * 2);
        ctx.fillStyle = color + "33";
        ctx.fill();
      }
      ctx.rotate(((t.track ?? 0) * Math.PI) / 180);
      ctx.fillStyle = color;
      ctx.strokeStyle = "rgba(10,10,10,.85)";
      ctx.lineWidth = 1.6;
      if (t.emitter === 7) {
        ctx.stroke(HELI_BODY);
        ctx.fill(HELI_BODY);
        ctx.beginPath();
        ctx.arc(0, -1, ROTOR_R, 0, Math.PI * 2);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      } else {
        ctx.stroke(PLANE);
        ctx.fill(PLANE);
      }
      ctx.restore();
      if (labelAll || (opts.labels && threat) || hover === t.icao) {
        ctx.font = "600 10.5px Inter, system-ui, sans-serif";
        ctx.lineWidth = 3;
        ctx.strokeStyle = "rgba(10,10,10,.8)";
        ctx.fillStyle = threat ? color : "#f4f4f5";
        const lx = v.x + 13;
        ctx.strokeText(targetName(t), lx, v.y - 2);
        ctx.fillText(targetName(t), lx, v.y - 2);
        ctx.font = "500 9.5px 'JetBrains Mono', ui-monospace, monospace";
        const d = targetDetail(t);
        ctx.fillStyle = "#d4d4d8";
        ctx.strokeText(d, lx, v.y + 9);
        ctx.fillText(d, lx, v.y + 9);
      }
      hits.push(v);
    }
    ctx.globalAlpha = 1;
  };

  // Hover: nearest aircraft within 14 px shows its details.
  const onMove = (e: L.LeafletMouseEvent) => {
    const x = e.layerPoint.x - origin.x;
    const y = e.layerPoint.y - origin.y;
    let best: Hit | null = null;
    let bd = 14 * 14;
    for (const hpt of hits) {
      const d = (hpt.x - x) ** 2 + (hpt.y - y) ** 2;
      if (d < bd) {
        bd = d;
        best = hpt;
      }
    }
    const id = best?.t.icao ?? null;
    if (id !== hover) {
      hover = id;
      draw();
    }
    if (!best) {
      tip.style.display = "none";
      return;
    }
    tip.innerHTML = tipHtml(best.t);
    tip.style.display = "block";
    const c = e.containerPoint;
    const size = map.getSize();
    tip.style.left = `${Math.min(c.x + 16, size.x - 210)}px`;
    tip.style.top = `${Math.max(4, c.y - 10)}px`;
  };
  const onOut = () => {
    tip.style.display = "none";
    if (hover) {
      hover = null;
      draw();
    }
  };
  const onZoomStart = () => {
    canvas.style.visibility = "hidden";
    tip.style.display = "none";
  };

  map.on("moveend zoomend resize viewreset", reset);
  map.on("zoomstart", onZoomStart);
  map.on("mousemove", onMove);
  map.on("mouseout", onOut);
  const frame = () => {
    raf = requestAnimationFrame(frame);
    if (live.trafficRev !== drawnRev) {
      draw();
      // Keep the hovered target's details current.
      if (hover && tip.style.display !== "none") {
        const t = hits.find((x) => x.t.icao === hover)?.t;
        if (t) tip.innerHTML = tipHtml(t);
      }
    }
  };
  reset();
  raf = requestAnimationFrame(frame);

  return {
    setOptions(o: TrafficOptions) {
      opts = o;
      if (!o.show) tip.style.display = "none";
      draw();
    },
    remove() {
      cancelAnimationFrame(raf);
      map.off("moveend zoomend resize viewreset", reset);
      map.off("zoomstart", onZoomStart);
      map.off("mousemove", onMove);
      map.off("mouseout", onOut);
      canvas.remove();
      tip.remove();
    },
  };
}

function metresPerPixel(map: L.Map): number {
  const c = map.getSize().divideBy(2);
  const a = map.containerPointToLatLng(c);
  const b = map.containerPointToLatLng(c.add([100, 0]));
  return a.distanceTo(b) / 100;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

function tipHtml(t: TrafficTarget): string {
  const color = t.on_ground ? GROUND_COLOR : THREAT_COLOR[t.threat];
  const row = (k: string, v: string) => `<span>${esc(i18n.t(`adsb.tip.${k}`))}</span><b>${v}</b>`;
  const rows = [
    row("icao", t.icao),
    row("alt", t.alt === null ? "—" : `${Math.round(t.alt)} m`),
    t.dalt !== null ? row("dalt", fmtRelAlt(t.dalt)) : "",
    t.dist !== null ? row("dist", fmtDistance(t.dist)) : "",
    t.speed !== null ? row("speed", `${Math.round(t.speed)} m/s`) : "",
    t.track !== null ? row("track", `${Math.round(t.track)}°`) : "",
    t.climb !== null && Math.abs(t.climb) >= 0.5 ? row("climb", `${t.climb.toFixed(1)} m/s`) : "",
    t.squawk !== null ? row("squawk", String(t.squawk).padStart(4, "0")) : "",
    t.tcpa !== null && t.threat !== "none" ? row("cpa", `${Math.round(t.tcpa)} s`) : "",
    row("age", `${(t.age_ms / 1000).toFixed(t.age_ms < 10_000 ? 1 : 0)} s`),
    row("from", esc(i18n.t(`adsb.source.${t.source}`))),
  ].join("");
  return `<div class="mvx-traffic-tip-h" style="color:${color}">${esc(targetName(t))}${t.on_ground ? ` · ${esc(i18n.t("adsb.onGround"))}` : ""}</div><div class="mvx-traffic-tip-g">${rows}</div>`;
}
