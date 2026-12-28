// ADS-B traffic on the map: one canvas for every aircraft, so hundreds of
// targets cost a few milliseconds per update instead of hundreds of DOM
// markers. The canvas sits in its own pane (above routes, below the vehicle and
// waypoints), moves with the map while dragging, and is redrawn only when new
// traffic arrives, the selection changes, or a pan or zoom ends.
//
// Look: filled top-down silhouettes in one bright colour, shaped and sized by
// the ADS-B emitter category and rotated to the track; a short trail fading
// behind each aircraft, its colour flowing with the altitude; compact callsign tags when zoomed
// in. Click an aircraft to select it: its whole trail is drawn and the details
// panel opens. Proximity threats keep their own colours on top.
import L from "leaflet";
import i18n from "../i18n";
import type { TrafficTarget } from "../lib/core";
import { fmtDistance } from "../lib/geo";
import { live, useApp } from "../lib/store";
import { ageAlpha, altBoth, altKey, fmtRelAlt, shownAlt, targetDetail, targetName, trafficColor, trafficLeader, trailRuns, trails, type TrailRun } from "../lib/traffic";
import { drawAircraft } from "./trafficIcon";

// ---------------------------------------------------------------- layer

/** Tags for every aircraft at this zoom and closer, or when this few are on screen. */
const LABEL_ZOOM = 10;
const LABEL_MAX = 60;
/** Second tag line (altitude) from this zoom. */
const DETAIL_ZOOM = 12;
/** Trails are pointless dots below this zoom (except the selected one). */
const TRAIL_ZOOM = 7;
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
    const runs = trailRuns(trails.get(t.icao) ?? [], t, selected, now);
    const path = (r: TrailRun) => r.pts.forEach((p, i) => (i ? ctx.lineTo(...project(p.lat, p.lon)) : ctx.moveTo(...project(p.lat, p.lon))));
    if (selected && runs.length) {
      // A dark edge, so white and yellow show on light maps too.
      ctx.globalAlpha = 0.45;
      ctx.strokeStyle = "#111113";
      ctx.lineWidth = 5;
      ctx.beginPath();
      runs.forEach(path);
      ctx.stroke();
    }
    ctx.lineWidth = selected ? 3 : 1.6;
    // See-through runs would show a dot where round ends overlap.
    ctx.lineCap = selected ? "round" : "butt";
    for (const r of runs) {
      ctx.globalAlpha = r.alpha;
      ctx.strokeStyle = r.color;
      ctx.beginPath();
      path(r);
      ctx.stroke();
    }
    ctx.lineCap = "round";
  };

  const tag = (t: TrafficTarget, x: number, y: number, color: string, detail: boolean, selected: boolean) => {
    const name = targetName(t);
    ctx.font = "700 10px Inter, system-ui, sans-serif";
    let tw = widths.get(name);
    if (tw === undefined) {
      tw = ctx.measureText(name).width;
      widths.set(name, tw);
    }
    const line2 = detail ? targetDetail(t) : "";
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
    const labelAll = opts.labels && (zoom >= LABEL_ZOOM || vis.length <= LABEL_MAX);
    for (const v of vis) {
      const t = v.t;
      const selected = t.icao === sel;
      const threat = t.threat !== "none";
      const color = trafficColor(t);
      ctx.globalAlpha = selected ? 1 : ageAlpha(t.age_ms);
      const ahead = trafficLeader(t);
      if (ahead) {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(v.x, v.y);
        ctx.lineTo(...project(ahead.lat, ahead.lon));
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.save();
      ctx.translate(v.x, v.y);
      drawAircraft(ctx, t, selected);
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

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Hover card: the essentials; the details panel has the rest. */
function tipHtml(t: TrafficTarget, selectable: boolean): string {
  const color = trafficColor(t);
  const line = (label: string, v: string) => `<span>${esc(i18n.t(label))}</span><b>${v}</b>`;
  const row = (k: string, v: string) => line(`adsb.tip.${k}`, v);
  const alt = shownAlt(t);
  const rows = [
    line(altKey(alt), alt ? altBoth(alt.m).join("<br>") : "—"),
    t.dalt !== null ? row("dalt", fmtRelAlt(t.dalt)) : "",
    t.dist !== null ? row("dist", fmtDistance(t.dist)) : "",
    t.speed !== null ? row("speed", `${Math.round(t.speed / 0.514444)} kt`) : "",
  ].join("");
  const foot = selectable ? `<div class="mvx-traffic-tip-f">${esc(i18n.t("adsb.clickForDetails"))}</div>` : "";
  return `<div class="mvx-traffic-tip-h" style="color:${color}">${esc(targetName(t))}${t.on_ground ? ` · ${esc(i18n.t("adsb.onGround"))}` : ""}</div><div class="mvx-traffic-tip-g">${rows}</div>${foot}`;
}
