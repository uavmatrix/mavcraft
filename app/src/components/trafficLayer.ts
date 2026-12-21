// ADS-B traffic on the map: one canvas for every aircraft, so hundreds of
// targets cost a few milliseconds per update instead of hundreds of DOM
// markers. The canvas sits in its own pane (above routes, below the vehicle and
// waypoints), moves with the map while dragging, and is redrawn only when new
// traffic arrives, the selection changes, or a pan or zoom ends.
//
// Look: filled top-down silhouettes in one bright colour, shaped and sized by
// the ADS-B emitter category and rotated to the track; a short trail fading
// behind each aircraft, coloured by altitude; compact callsign tags when zoomed
// in. Click an aircraft to select it: its whole trail is drawn and the details
// panel opens. Proximity threats keep their own colours on top.
import L from "leaflet";
import i18n from "../i18n";
import type { TrafficTarget } from "../lib/core";
import { fmtDistance } from "../lib/geo";
import { live, useApp } from "../lib/store";
import { GROUND_COLOR, THREAT_COLOR, TRAIL_DRAW_MS, ageAlpha, altColor, fmtRelAlt, targetName, trails } from "../lib/traffic";
import { isolate } from "../lib/bidi";

// ---------------------------------------------------------------- silhouettes
// Our own drawings, nose up (north), centred on 0,0, about 24 px across at scale 1.

const JET = new Path2D(
  "M0 -12 C1.1 -12 1.7 -10.6 1.7 -9 L1.7 -3.4 L11 2 L11 3.9 L1.7 1.4 L1.4 7.6 L4.6 9.9 L4.6 11.3 L0.5 10.4 L0 11.6 L-0.5 10.4 L-4.6 11.3 L-4.6 9.9 L-1.4 7.6 L-1.7 1.4 L-11 3.9 L-11 2 L-1.7 -3.4 L-1.7 -9 C-1.7 -10.6 -1.1 -12 0 -12 Z",
);
// Wide-body: the jet plus four engine pods.
const HEAVY_ENGINES = new Path2D("M3.6 -1.6 h1.6 v3 h-1.6 Z M7.2 0.5 h1.5 v2.8 h-1.5 Z M-5.2 -1.6 h1.6 v3 h-1.6 Z M-8.7 0.5 h1.5 v2.8 h-1.5 Z");
// Straight wing and a propeller: light aircraft and ultralights.
const LIGHT = new Path2D(
  "M0 -9.5 C0.9 -9.5 1.4 -8.6 1.4 -7 L1.4 -4.4 L10.5 -4 L10.5 -1.4 L1.4 -1 L1 5.6 L4.2 6.5 L4.2 8.1 L0 7.6 L-4.2 8.1 L-4.2 6.5 L-1 5.6 L-1.4 -1 L-10.5 -1.4 L-10.5 -4 L-1.4 -4.4 L-1.4 -7 C-1.4 -8.6 -0.9 -9.5 0 -9.5 Z M-3 -10.6 h6 v1 h-6 Z",
);
// Very long, slender wings.
const GLIDER = new Path2D(
  "M0 -6.5 C0.8 -6.5 1 -5.4 1 -4.3 L1 -2.6 L14 -2.1 L14 -0.9 L1 -0.6 L0.6 8 L3.2 8.6 L3.2 9.7 L-3.2 9.7 L-3.2 8.6 L-0.6 8 L-1 -0.6 L-14 -0.9 L-14 -2.1 L-1 -2.6 L-1 -4.3 C-1 -5.4 -0.8 -6.5 0 -6.5 Z",
);
// Swept delta: highly manoeuvrable aircraft.
const FAST = new Path2D("M0 -12 L1.5 -6 L1.9 -1.2 L9 5 L9 7 L1.9 5.4 L1.5 8 L4 10.4 L4 11.5 L0 10.6 L-4 11.5 L-4 10.4 L-1.5 8 L-1.9 5.4 L-9 7 L-9 5 L-1.9 -1.2 L-1.5 -6 Z");
const HELI_BODY = new Path2D(
  "M0 -6 C3 -6 3.6 -2 3.4 1 C3.2 3.6 1.6 5 0.9 5 L0.7 11 L2.6 11.6 L2.6 12.8 L-2.6 12.8 L-2.6 11.6 L-0.7 11 L-0.9 5 C-1.6 5 -3.2 3.6 -3.4 1 C-3.6 -2 -3 -6 0 -6 Z",
);
const BALLOON = new Path2D("M0 -9 C5 -9 7 -5.5 7 -2.5 C7 1.5 3 4 1.5 6 L1.5 7.5 L-1.5 7.5 L-1.5 6 C-3 4 -7 1.5 -7 -2.5 C-7 -5.5 -5 -9 0 -9 Z M-1.8 8.5 h3.6 v2.6 h-3.6 Z");
const UAV = new Path2D("M-1.6 -1.6 L-6 -6 M1.6 -1.6 L6 -6 M-1.6 1.6 L-6 6 M1.6 1.6 L6 6");
const UAV_FILL = new Path2D("M-2.4 -2.4 h4.8 v4.8 h-4.8 Z M-6 -9.2 a3.2 3.2 0 1 0 0.01 0 Z M6 -9.2 a3.2 3.2 0 1 0 0.01 0 Z M-6 2.8 a3.2 3.2 0 1 0 0.01 0 Z M6 2.8 a3.2 3.2 0 1 0 0.01 0 Z");
const GROUND = new Path2D("M-3.5 -5 h7 v10 h-7 Z");

type Kind = "jet" | "heavy" | "light" | "glider" | "fast" | "heli" | "balloon" | "uav" | "ground";

/** ADSB_EMITTER_TYPE → silhouette and scale. */
function shapeOf(emitter: number): [Kind, number] {
  switch (emitter) {
    case 1: return ["light", 0.85];
    case 2: return ["jet", 0.85];
    case 3: return ["jet", 1.0];
    case 4: return ["heavy", 1.15];
    case 5: return ["heavy", 1.25];
    case 6: return ["fast", 0.95];
    case 7: return ["heli", 0.95];
    case 9: return ["glider", 0.9];
    case 10: case 11: return ["balloon", 0.85];
    case 12: return ["light", 0.75];
    case 14: return ["uav", 0.85];
    case 15: case 16: case 17: case 18: case 19: return ["ground", 0.8];
    default: return ["jet", 0.95];
  }
}

function drawShape(ctx: CanvasRenderingContext2D, kind: Kind, fill: string) {
  ctx.fillStyle = fill;
  const both = (p: Path2D) => {
    ctx.stroke(p);
    ctx.fill(p);
  };
  switch (kind) {
    case "jet": both(JET); break;
    case "heavy": both(JET); ctx.fill(HEAVY_ENGINES); break;
    case "light": both(LIGHT); break;
    case "glider": both(GLIDER); break;
    case "fast": both(FAST); break;
    case "balloon": both(BALLOON); break;
    case "ground": both(GROUND); break;
    case "heli": {
      both(HELI_BODY);
      const w = ctx.lineWidth;
      ctx.beginPath();
      ctx.arc(0, -1, 9, 0, Math.PI * 2);
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = fill;
      ctx.stroke();
      ctx.lineWidth = w;
      break;
    }
    case "uav": {
      const s = ctx.strokeStyle;
      ctx.lineWidth = 2;
      ctx.strokeStyle = fill;
      ctx.stroke(UAV);
      ctx.strokeStyle = s;
      ctx.lineWidth = 1.4;
      both(UAV_FILL);
      break;
    }
  }
}

// ---------------------------------------------------------------- layer

/** Tags for every aircraft at this zoom and closer, or when this few are on screen. */
const LABEL_ZOOM = 10;
const LABEL_MAX = 60;
/** Second tag line (altitude) from this zoom. */
const DETAIL_ZOOM = 12;
/** Trails are pointless dots below this zoom (except the selected one). */
const TRAIL_ZOOM = 7;
/** How far ahead the velocity leader of a threat points, s. */
const LEADER_S = 30;
const PAD = 0.3;

export interface TrafficOptions {
  show: boolean;
  labels: boolean;
  /** Click to select (off in the Plan view, where clicks add waypoints). */
  selectable: boolean;
}

interface Hit {
  x: number;
  y: number;
  t: TrafficTarget;
}

/** Add the traffic layer to `map`. Returns functions to update its options and to remove it. */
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
  const widths = new Map<string, number>();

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

  const project = (lat: number, lon: number) => {
    const p = map.latLngToLayerPoint([lat, lon]);
    return [p.x - origin.x, p.y - origin.y] as const;
  };

  const drawTrail = (t: TrafficTarget, selected: boolean, now: number) => {
    const tr = trails.get(t.icao);
    if (!tr || tr.length < 1) return;
    const [hx, hy] = project(t.lat, t.lon);
    if (selected) {
      // The whole trail, every segment coloured by its altitude.
      ctx.lineWidth = 3;
      ctx.globalAlpha = 1;
      let [px, py] = project(tr[0].lat, tr[0].lon);
      for (let i = 1; i <= tr.length; i++) {
        const p = i < tr.length ? tr[i] : null;
        const [x, y] = p ? project(p.lat, p.lon) : [hx, hy];
        ctx.strokeStyle = altColor((p ?? tr[i - 1]).alt);
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(x, y);
        ctx.stroke();
        px = x;
        py = y;
      }
      return;
    }
    // Recent part only, in three steps fading towards the tail.
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = altColor(t.alt);
    const base = ageAlpha(t.age_ms);
    let i = tr.length - 1;
    let px = hx;
    let py = hy;
    for (const [until, a] of [
      [TRAIL_DRAW_MS / 3, 0.75],
      [(TRAIL_DRAW_MS * 2) / 3, 0.45],
      [TRAIL_DRAW_MS, 0.2],
    ] as const) {
      ctx.globalAlpha = a * base;
      ctx.beginPath();
      ctx.moveTo(px, py);
      let drew = false;
      while (i >= 0 && now - tr[i].t <= until) {
        [px, py] = project(tr[i].lat, tr[i].lon);
        ctx.lineTo(px, py);
        drew = true;
        i--;
      }
      if (drew) ctx.stroke();
      if (i < 0) break;
    }
  };

  const tag = (t: TrafficTarget, x: number, y: number, color: string, detail: boolean, selected: boolean) => {
    const name = targetName(t);
    ctx.font = "700 10px Inter, system-ui, sans-serif";
    let tw = widths.get(name);
    if (tw === undefined) {
      tw = ctx.measureText(name).width;
      widths.set(name, tw);
    }
    const line2 = detail ? `${t.alt === null ? "—" : Math.round(t.alt)} m${t.age_ms >= 3000 ? ` · ${isolate(`${Math.round(t.age_ms / 1000)} s`)}` : ""}` : "";
    ctx.font = "500 9px 'JetBrains Mono', ui-monospace, monospace";
    const w2 = line2 ? ctx.measureText(line2).width : 0;
    const bw = Math.max(tw, w2) + 8;
    const bh = line2 ? 25 : 14;
    const bx = x + 12;
    const by = y - 7;
    ctx.fillStyle = selected ? color : "rgba(17,17,19,.82)";
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 3);
    ctx.fill();
    ctx.fillStyle = selected ? "#111113" : t.threat !== "none" ? color : "#fafafa";
    ctx.font = "700 10px Inter, system-ui, sans-serif";
    ctx.fillText(name, bx + 4, by + 10.5);
    if (line2) {
      ctx.fillStyle = selected ? "#111113" : "#d4d4d8";
      ctx.font = "500 9px 'JetBrains Mono', ui-monospace, monospace";
      ctx.fillText(line2, bx + 4, by + 21.5);
    }
  };

  const draw = () => {
    drawnRev = live.trafficRev;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    hits = [];
    if (!opts.show) return;
    const sel = useApp.getState().trafficSel;
    const zoom = map.getZoom();
    const now = performance.now();
    // Project and cull; the selected aircraft goes last so it draws on top.
    const vis: Hit[] = [];
    let selHit: Hit | null = null;
    for (const t of live.traffic) {
      const [x, y] = project(t.lat, t.lon);
      if (t.icao === sel) {
        selHit = { x, y, t };
        continue;
      }
      if (x < -30 || y < -30 || x > w + 30 || y > h + 30) continue;
      vis.push({ x, y, t });
    }
    if (selHit) vis.push(selHit);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    // Trails under every aircraft.
    for (const v of vis) {
      const selected = v.t.icao === sel;
      if (selected || zoom >= TRAIL_ZOOM) drawTrail(v.t, selected, now);
    }
    const mpp = metresPerPixel(map);
    const labelAll = opts.labels && (zoom >= LABEL_ZOOM || vis.length <= LABEL_MAX);
    for (const v of vis) {
      const t = v.t;
      const selected = t.icao === sel;
      const threat = t.threat !== "none";
      const color = t.on_ground ? GROUND_COLOR : THREAT_COLOR[t.threat];
      ctx.globalAlpha = selected ? 1 : ageAlpha(t.age_ms);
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
      const [kind, scale] = shapeOf(t.emitter);
      ctx.save();
      ctx.translate(v.x, v.y);
      if (threat || selected) {
        ctx.beginPath();
        ctx.arc(0, 0, 16 * scale, 0, Math.PI * 2);
        ctx.fillStyle = selected && !threat ? "rgba(255,255,255,.22)" : color + "38";
        ctx.fill();
      }
      const s = scale * (t.on_ground ? 0.75 : selected ? 1.2 : 1);
      ctx.scale(s, s);
      if (kind !== "balloon" && kind !== "uav") ctx.rotate(((t.track ?? 0) * Math.PI) / 180);
      ctx.strokeStyle = selected ? "#ffffff" : "rgba(15,15,15,.9)";
      ctx.lineWidth = (selected ? 2.2 : 1.3) / s;
      drawShape(ctx, kind, color);
      ctx.restore();
      if (opts.labels && (labelAll || threat || selected || hover === t.icao)) {
        tag(t, v.x, v.y, color, zoom >= DETAIL_ZOOM || selected || threat, selected);
      }
      hits.push(v);
    }
    ctx.globalAlpha = 1;
  };

  const nearest = (e: L.LeafletMouseEvent): Hit | null => {
    const x = e.layerPoint.x - origin.x;
    const y = e.layerPoint.y - origin.y;
    let best: Hit | null = null;
    let bd = 16 * 16;
    for (const hpt of hits) {
      const d = (hpt.x - x) ** 2 + (hpt.y - y) ** 2;
      if (d <= bd) {
        bd = d;
        best = hpt;
      }
    }
    return best;
  };

  // Hover: a quick look. Click: select (details panel and the full trail).
  const onMove = (e: L.LeafletMouseEvent) => {
    const best = nearest(e);
    const id = best?.t.icao ?? null;
    map.getContainer().style.cursor = id && opts.selectable ? "pointer" : "";
    // Aircraft are drawn on a canvas, not as elements: tell double-click handlers (swap views) one is under the pointer.
    if (id) map.getContainer().dataset.overTarget = "";
    else delete map.getContainer().dataset.overTarget;
    if (id !== hover) {
      hover = id;
      draw();
    }
    if (!best || best.t.icao === useApp.getState().trafficSel) {
      tip.style.display = "none";
      return;
    }
    tip.innerHTML = tipHtml(best.t, opts.selectable);
    tip.style.display = "block";
    const c = e.containerPoint;
    const size = map.getSize();
    tip.style.left = `${Math.min(c.x + 16, size.x - 210)}px`;
    tip.style.top = `${Math.max(4, c.y - 10)}px`;
  };
  const onClick = (e: L.LeafletMouseEvent) => {
    if (!opts.selectable || !opts.show) return;
    const best = nearest(e);
    const s = useApp.getState();
    if (best) {
      tip.style.display = "none";
      s.set({ trafficSel: best.t.icao, trafficSelTarget: best.t });
    } else if (s.trafficSel) {
      s.set({ trafficSel: null, trafficSelTarget: null });
    }
  };
  const onOut = () => {
    tip.style.display = "none";
    delete map.getContainer().dataset.overTarget;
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
  map.on("click", onClick);
  const unsub = useApp.subscribe((s, p) => {
    if (s.trafficSel !== p.trafficSel) draw();
  });
  const frame = () => {
    raf = requestAnimationFrame(frame);
    if (live.trafficRev !== drawnRev) {
      draw();
      if (hover && tip.style.display !== "none") {
        const t = hits.find((x) => x.t.icao === hover)?.t;
        if (t) tip.innerHTML = tipHtml(t, opts.selectable);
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
      unsub();
      map.off("moveend zoomend resize viewreset", reset);
      map.off("zoomstart", onZoomStart);
      map.off("mousemove", onMove);
      map.off("mouseout", onOut);
      map.off("click", onClick);
      delete map.getContainer().dataset.overTarget;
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

/** Hover card: the essentials; the details panel has the rest. */
function tipHtml(t: TrafficTarget, selectable: boolean): string {
  const color = t.on_ground ? GROUND_COLOR : THREAT_COLOR[t.threat];
  const row = (k: string, v: string) => `<span>${esc(i18n.t(`adsb.tip.${k}`))}</span><b>${v}</b>`;
  const rows = [
    row("alt", t.alt === null ? "—" : isolate(`${Math.round(t.alt)} m`)),
    t.dalt !== null ? row("dalt", fmtRelAlt(t.dalt)) : "",
    t.dist !== null ? row("dist", fmtDistance(t.dist)) : "",
    t.speed !== null ? row("speed", `${Math.round(t.speed / 0.514444)} kt`) : "",
  ].join("");
  const foot = selectable ? `<div class="mvx-traffic-tip-f">${esc(i18n.t("adsb.clickForDetails"))}</div>` : "";
  return `<div class="mvx-traffic-tip-h" style="color:${color}">${esc(targetName(t))}${t.on_ground ? ` · ${esc(i18n.t("adsb.onGround"))}` : ""}</div><div class="mvx-traffic-tip-g">${rows}</div>${foot}`;
}
