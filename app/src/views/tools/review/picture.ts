// Pictures of Log review, drawn for a report rather than grabbed from the
// screen: the log's name, time and firmware on top, the graph's fields with
// their values, the graph, and the map with the messages of that stretch.
import i18n from "../../../i18n";
import branding from "../../../branding.json";
import type L from "leaflet";
import { drawGraph, eventMarks, fitText, fmtDelta, fmtVal, paletteOf, paramMarks, sid, type GraphScene, type Palette } from "./graphDraw";
import { api, CALC, eventSeverity, eventText, fmtLogTime, fmtUtc, plotName, useReview, type Measure } from "../../../lib/review";
import { shownPanels, useReviewLayout } from "../../../lib/reviewLayout";
import { inTauri } from "../../../lib/core";

/** What the graph on the page holds that isn't in the store: its samples and the measured values. */
export interface GraphHandle {
  size: { w: number; h: number };
  data: GraphScene["data"];
  turns: GraphScene["turns"];
  measured: (Measure | null)[];
}
/** The graph and the map on the page now, for the picture. */
export const onPage: { graph: GraphHandle | null; map: L.Map | null } = { graph: null, map: null };

const SCALE = 2;
const PAD = 12;
const GAP = 14;
const FONT = "Inter, system-ui, -apple-system, 'Segoe UI', sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

type Matrix = [number, number, number, number][];

/**
 * The dark map's CSS filter (.mvx-dark-tiles in styles.css) as one colour
 * matrix, because WebKit can't use CSS filters on a canvas:
 * invert(1) hue-rotate(180deg) brightness(.92) contrast(.88) saturate(.55).
 */
export function darkMatrix(): Matrix {
  const mul = (b: Matrix, a: Matrix): Matrix =>
    b.map((r) => [0, 1, 2, 3].map((k) => r[0] * a[0][k] + r[1] * a[1][k] + r[2] * a[2][k] + (k === 3 ? r[3] : 0)) as [number, number, number, number]);
  const scale = (k: number, o = 0): Matrix => [
    [k, 0, 0, o],
    [0, k, 0, o],
    [0, 0, k, o],
  ];
  const [r, g, b] = [0.213, 0.715, 0.072];
  // hue-rotate(180deg): cos = -1, sin = 0.
  const hue: Matrix = [
    [2 * r - 1, 2 * g, 2 * b, 0],
    [2 * r, 2 * g - 1, 2 * b, 0],
    [2 * r, 2 * g, 2 * b - 1, 0],
  ];
  const k = 0.55;
  const sat: Matrix = [
    [r + (1 - r) * k, g - g * k, b - b * k, 0],
    [r - r * k, g + (1 - g) * k, b - b * k, 0],
    [r - r * k, g - g * k, b + (1 - b) * k, 0],
  ];
  return [scale(-1, 1), hue, scale(0.92), scale(0.88, 0.5 - 0.44), sat].reduce((acc, m) => mul(m, acc));
}

/** Darken map pixels in place, as the page does with CSS. */
export function darken(px: Uint8ClampedArray) {
  const m = darkMatrix();
  for (let i = 0; i < px.length; i += 4) {
    const [r, g, b] = [px[i], px[i + 1], px[i + 2]];
    for (let k = 0; k < 3; k++) px[i + k] = m[k][0] * r + m[k][1] * g + m[k][2] * b + m[k][3] * 255;
  }
}

/** The map as it is on the page: tiles, path and position. */
function drawMap(map: L.Map): HTMLCanvasElement {
  const box = map.getContainer();
  const r = box.getBoundingClientRect();
  // Screen pixels to the page's own under the interface scale.
  const k = box.clientWidth / (r.width || 1);
  const out = document.createElement("canvas");
  out.width = Math.round(box.clientWidth * SCALE);
  out.height = Math.round(box.clientHeight * SCALE);
  const g = out.getContext("2d", { willReadFrequently: true })!;
  g.fillStyle = getComputedStyle(box).backgroundColor;
  g.fillRect(0, 0, out.width, out.height);
  const place = (el: HTMLImageElement | HTMLCanvasElement) => {
    const e = el.getBoundingClientRect();
    // Whole pixels, so no seams show between the tiles.
    const [x0, x1, y0, y1] = [e.left - r.left, e.right - r.left, e.top - r.top, e.bottom - r.top].map((v) => Math.round(v * k * SCALE));
    g.drawImage(el, x0, y0, x1 - x0, y1 - y0);
  };
  const layers = [...box.querySelectorAll<HTMLElement>(".leaflet-tile-pane > .leaflet-layer")].sort((a, b) => Number(a.style.zIndex) - Number(b.style.zIndex));
  for (const l of layers) {
    for (const img of l.querySelectorAll<HTMLImageElement>("img.leaflet-tile-loaded")) if (img.complete && img.naturalWidth) place(img);
    if (l.classList.contains("mvx-dark-tiles")) {
      const px = g.getImageData(0, 0, out.width, out.height);
      darken(px.data);
      g.putImageData(px, 0, 0);
    }
  }
  for (const c of box.querySelectorAll<HTMLCanvasElement>(".leaflet-overlay-pane canvas")) place(c);
  // Map data must keep its credit.
  const credit = (box.querySelector(".leaflet-control-attribution")?.textContent ?? "").replace(/^\s*Leaflet\s*\|\s*/, "").trim();
  if (credit) {
    g.scale(SCALE, SCALE);
    g.font = `9px ${FONT}`;
    const text = fitText(g, credit, box.clientWidth - 12);
    const w = g.measureText(text).width + 8;
    g.fillStyle = "rgba(0,0,0,0.6)";
    g.fillRect(box.clientWidth - w, box.clientHeight - 14, w, 14);
    g.fillStyle = "#fff";
    g.textBaseline = "middle";
    g.fillText(text, box.clientWidth - w + 4, box.clientHeight - 6.5);
  }
  return out;
}

export type PictureOf = "view" | "graph";

/** What a picture would show with the layout as it is. */
export function pictureParts(of: PictureOf): { graph: boolean; map: boolean; messages: boolean } {
  const p = shownPanels(useReviewLayout.getState());
  const graph = p.graph && useReview.getState().plotted.length > 0;
  if (of === "graph") return { graph, map: false, messages: false };
  return { graph, map: p.map, messages: p.messages };
}

/** Draw the picture. Throws when there is nothing to draw. */
export function drawPicture(of: PictureOf): HTMLCanvasElement {
  const st = useReview.getState();
  const layout = useReviewLayout.getState();
  const { info, view } = st;
  const want = pictureParts(of);
  const gr = want.graph ? onPage.graph : null;
  const map = want.map ? onPage.map : null;
  if (!info || (!gr && !map)) throw new Error("nothing to draw");
  const c: Palette = paletteOf(document.documentElement);
  const muted = getComputedStyle(document.documentElement).getPropertyValue("--muted").trim() || c.dim;

  const mapPic = map ? drawMap(map) : null;
  const mapW = mapPic ? mapPic.width / SCALE : 0;
  const mapH = mapPic ? mapPic.height / SCALE : 0;
  const below = layout.below && !!gr;
  const graphW = gr ? Math.max(gr.size.w, 480) : 0;
  const innerW = !gr ? Math.max(mapW, 480) : !mapPic ? graphW : below ? Math.max(graphW, mapW) : graphW + GAP + mapW;

  // Text is measured first, so the picture is as tall as it needs.
  const probe = document.createElement("canvas").getContext("2d")!;
  const cursor = st.pin;
  const measure = st.measure;
  const both = measure && measure[0] !== null && measure[1] !== null;
  const units = new Map<string, string | undefined>(info.messages.flatMap((m) => m.fields.map((f) => [`${m.key}|${f.name}`, f.unit] as const)));
  const at = (p: { key: string; field: string }) => {
    const s = gr?.data.get(sid(p));
    if (!s || cursor === null) return null;
    let v: number | null = null;
    for (let i = 0; i < s.t.length && s.t[i] <= cursor; i++) v = s.v[i];
    return v;
  };
  probe.font = `11px ${FONT}`;
  const legendW = gr ? graphW : 0;
  const chips = gr
    ? st.plotted.map((p) => {
        const name = plotName(p);
        const unit = p.key === CALC ? undefined : units.get(sid(p));
        const value = cursor === null ? (unit ?? "") : `${fmtVal(at(p))}${unit ? ` ${unit}` : ""}`;
        return { p, name, value, w: 16 + probe.measureText(name).width + (value ? 6 + probe.measureText(value).width : 0) + 14 };
      })
    : [];
  let rows = chips.length ? 1 : 0;
  let x = 0;
  const placed = chips.map((ch) => {
    if (x > 0 && x + ch.w > legendW) {
      rows++;
      x = 0;
    }
    const at = { ...ch, x, row: rows - 1 };
    x += ch.w;
    return at;
  });
  const tableH = gr && both ? (st.plotted.length + 1) * 16 + 6 : 0;
  const legendH = rows * 17 + (rows ? 5 : 0) + tableH;
  const HEAD = 44;
  // Beside the map the graph fills the picture's height; the picture is as tall as the page's.
  const pageH = gr ? Math.max(gr.size.h, 260) + legendH : 0;
  const bodyH = !gr ? mapH : !mapPic || below ? pageH : Math.max(pageH, mapH + (want.messages ? 120 : 0));
  const totalH = HEAD + bodyH + (below && mapPic ? GAP + mapH : 0);

  const out = document.createElement("canvas");
  out.width = Math.round((innerW + PAD * 2) * SCALE);
  out.height = Math.round((totalH + PAD * 2) * SCALE);
  const g = out.getContext("2d")!;
  g.scale(SCALE, SCALE);
  g.fillStyle = c.bg;
  g.fillRect(0, 0, innerW + PAD * 2, totalH + PAD * 2);
  g.translate(PAD, PAD);

  // Header.
  g.textBaseline = "alphabetic";
  g.font = `600 14px ${FONT}`;
  g.fillStyle = c.fg;
  const range = `${fmtLogTime(view[0], true)} – ${fmtLogTime(view[1], true)}`;
  g.textAlign = "right";
  g.font = `600 12px ${MONO}`;
  g.fillText(range, innerW, 13);
  const rangeW = g.measureText(range).width;
  g.font = `11px ${FONT}`;
  g.fillStyle = muted;
  g.fillText(branding.name, innerW, 30);
  const brandW = g.measureText(branding.name).width;
  g.textAlign = "left";
  g.font = `600 14px ${FONT}`;
  g.fillStyle = c.fg;
  g.fillText(fitText(g, info.name, innerW - rangeW - 16), 0, 13);
  g.font = `11px ${FONT}`;
  g.fillStyle = muted;
  const sub = [info.firmware, info.start_utc_us ? fmtUtc(info.start_utc_us + view[0] * 1e6) : null].filter(Boolean).join(" · ");
  g.fillText(fitText(g, sub, innerW - brandW - 16), 0, 30);

  if (gr) {
    g.save();
    g.translate(0, HEAD);
    g.textBaseline = "middle";
    for (const ch of placed) {
      const y = ch.row * 17 + 8;
      g.fillStyle = ch.p.color;
      g.fillRect(ch.x, y - 1.5, 11, 3);
      g.font = `11px ${FONT}`;
      g.fillStyle = muted;
      g.fillText(ch.name, ch.x + 16, y);
      const w = g.measureText(ch.name).width;
      g.fillStyle = c.fg;
      if (ch.value) g.fillText(ch.value, ch.x + 16 + w + 6, y);
    }
    if (both) {
      const top = rows * 17 + 5;
      const a = Math.min(measure[0]!, measure[1]!);
      const b = Math.max(measure[0]!, measure[1]!);
      const cols = [`A ${fmtLogTime(a, true)}`, `B ${fmtLogTime(b, true)}`, `Δ ${fmtDelta(b - a)}`, i18n.t("review.measure.min"), i18n.t("review.measure.mean"), i18n.t("review.measure.max")];
      const nameW = Math.min(220, graphW * 0.34);
      const cw = Math.min(110, (graphW - nameW) / cols.length);
      const cell = (text: string, col: number, y: number) => {
        g.textAlign = "right";
        g.fillText(fitText(g, text, cw - 8), nameW + (col + 1) * cw, y);
      };
      g.font = `10.5px ${FONT}`;
      g.fillStyle = muted;
      cols.forEach((t, i) => cell(t, i, top + 8));
      st.plotted.forEach((p, i) => {
        const y = top + 8 + (i + 1) * 16;
        const m = gr.measured[i];
        g.textAlign = "left";
        g.fillStyle = p.color;
        g.fillRect(0, y - 1.5, 8, 3);
        g.fillStyle = muted;
        g.font = `10.5px ${FONT}`;
        g.fillText(fitText(g, plotName(p), nameW - 16), 13, y);
        g.fillStyle = c.fg;
        g.font = `10.5px ${MONO}`;
        [m?.a, m?.b, deltaOf(m, gr.turns.get(sid(p))), m?.min, m?.mean, m?.max].forEach((v, k) => cell(fmtVal(v), k, y));
      });
      g.textAlign = "left";
    }
    g.translate(0, legendH);
    drawGraph(
      g,
      {
        w: graphW,
        h: bodyH - legendH,
        info,
        plotted: st.plotted,
        view,
        yZoom: st.yZoom,
        data: gr.data,
        turns: gr.turns,
        marks: [...(layout.marks ? eventMarks(info.events, view[0], view[1]) : []), ...(layout.paramMarks ? paramMarks(st.changes, view[0], view[1]) : [])],
        cursor,
        pin: cursor,
        measure,
      },
      c,
    );
    g.restore();
  }
  if (mapPic) {
    const mx = gr && !below ? graphW + GAP : 0;
    const my = HEAD + (below ? bodyH + GAP : 0);
    g.drawImage(mapPic, mx, my, mapW, mapH);
    // The messages of this stretch fill what is left beside or under the map.
    const box = below ? { x: mapW + GAP, y: my, w: innerW - mapW - GAP, h: mapH } : { x: mx, y: my + mapH + GAP, w: mapW, h: bodyH - mapH - GAP };
    if (want.messages && gr && box.w > 120 && box.h > 30) drawMessages(g, box, c, muted);
  }
  return out;
}

function drawMessages(g: CanvasRenderingContext2D, box: { x: number; y: number; w: number; h: number }, c: Palette, muted: string) {
  const { info, view } = useReview.getState();
  const list = info!.events.filter((e) => e.t >= view[0] && e.t <= view[1]);
  const fit = Math.max(1, Math.floor(box.h / 15));
  // Too many to show: what matters first, still in order of time.
  const keep = new Set([...list].sort((a, b) => eventSeverity(b) - eventSeverity(a) || a.t - b.t).slice(0, fit));
  g.textBaseline = "middle";
  g.textAlign = "left";
  let y = box.y + 8;
  for (const e of list) {
    if (!keep.has(e)) continue;
    const sev = eventSeverity(e);
    g.font = `10.5px ${MONO}`;
    g.fillStyle = c.dim;
    g.fillText(fmtLogTime(e.t, true), box.x, y);
    g.font = `11px ${FONT}`;
    g.fillStyle = sev === 2 ? c.bad : sev === 1 ? c.warn : muted;
    g.fillText(fitText(g, eventText(e), box.w - 56), box.x + 56, y);
    y += 15;
  }
}

/** Change from A to B; the short way round for a heading. */
export function deltaOf(m: Measure | null | undefined, turn?: number): number | null {
  if (!m || m.a === null || m.b === null) return null;
  const d = m.b - m.a;
  return turn ? d - turn * Math.round(d / turn) : d;
}

/** "flight_23m47s-25m20s" + ext, from the log's name and the stretch shown. */
export function pictureName(log: string, [a, b]: [number, number], ext: string): string {
  const stem = log.replace(/\.[^.]+$/, "") || "flight";
  const f = (s: number) => {
    const n = Math.max(0, Math.round(s));
    const h = Math.floor(n / 3600);
    return `${h ? `${h}h` : ""}${String(Math.floor((n % 3600) / 60)).padStart(h ? 2 : 1, "0")}m${String(n % 60).padStart(2, "0")}s`;
  };
  return `${stem}_${f(a)}-${f(b)}.${ext}`;
}

function toPng(c: HTMLCanvasElement): Promise<Blob> {
  return new Promise((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error("no picture"))), "image/png"));
}

/** Save a picture through a save dialog, beside the log. Resolves to the path, or null when cancelled. */
export async function savePicture(of: PictureOf): Promise<string | null> {
  const { info, view } = useReview.getState();
  const png = drawPicture(of).toDataURL("image/png");
  const name = pictureName(info!.name, view, of === "graph" ? "graph.png" : "png").replace(".graph.", "_graph.");
  if (inTauri) return api.savePicture(name, png.slice(png.indexOf(",") + 1));
  // The browser preview has no save dialog.
  const a = document.createElement("a");
  a.href = png;
  a.download = name;
  a.click();
  return name;
}

/** Put a picture on the clipboard, to paste into a report or a chat. */
export async function copyPicture(of: PictureOf): Promise<void> {
  const blob = toPng(drawPicture(of));
  // WebKit wants the promise itself: the copy must start inside the click.
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}
