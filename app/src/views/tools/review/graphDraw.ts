// Drawing the log graph on a canvas: the one on the page (LogGraph.tsx) and
// the one in a saved picture (picture.ts) are the same drawing.
import i18n from "../../../i18n";
import {
  CALC,
  changeText,
  eventSeverity,
  eventText,
  fmtLogTime,
  niceTicks,
  paneCount,
  paneZoom,
  rangeOf,
  timeTicks,
  valueAt,
  type LogEvent,
  type LogInfo,
  type ParamChange,
  type Plotted,
  type Series,
  type YZoom,
} from "../../../lib/review";
import { isCompassLogField, turnWrapCrossing } from "../../../lib/angles";
import { modeColor, modeName } from "./modes";

export type Axis = "left" | "right";

/** Space around the plot: the mode names above, the time below, the values at the sides. */
export const M = { top: 20, bottom: 20, left: 52, rightAxis: 52, right: 12 };
/** Space between two stacked graphs. */
export const PANE_GAP = 10;

export const sid = (p: { key: string; field: string }) => `${p.key}|${p.field}`;

export interface PlotBox {
  w: number;
  h: number;
}

/** Size of the plot itself (every stacked graph and the gaps between them) in a canvas of w × h. */
export function plotBox(w: number, h: number, hasRight: boolean): PlotBox {
  return { w: Math.max(10, w - M.left - (hasRight ? M.rightAxis : M.right)), h: Math.max(10, h - M.top - M.bottom) };
}

/** The rows of one stacked graph. */
export interface PaneBox {
  top: number;
  h: number;
}

/** Where each of `n` stacked graphs sits in a plot `plotH` high: equal shares, top to bottom. */
export function paneBoxes(plotH: number, n: number): PaneBox[] {
  const h = Math.max(10, (plotH - PANE_GAP * (n - 1)) / n);
  return Array.from({ length: n }, (_, i) => ({ top: M.top + i * (h + PANE_GAP), h }));
}

/** The stacked graph at pixel row y: the one it is in, or the nearest. */
export function paneAt(boxes: readonly PaneBox[], y: number): number {
  let best = 0;
  let bd = Infinity;
  boxes.forEach((b, i) => {
    const d = y < b.top ? b.top - y : y > b.top + b.h ? y - b.top - b.h : 0;
    if (d < bd) {
      bd = d;
      best = i;
    }
  });
  return best;
}

export function fmtVal(v: number | null | undefined): string {
  if (v === null || v === undefined || !isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a >= 1e6 || (a > 0 && a < 1e-3)) return v.toExponential(2);
  if (a >= 1000) return v.toFixed(0);
  if (a >= 100) return v.toFixed(1);
  if (a >= 1) return v.toFixed(2);
  return v.toFixed(4);
}

export interface Palette {
  line: string;
  dim: string;
  fg: string;
  bg: string;
  primary: string;
  ok: string;
  warn: string;
  bad: string;
  /** Parameter changes. */
  param: string;
}

export function paletteOf(el: Element): Palette {
  const css = getComputedStyle(el);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    line: v("--line", "#333"),
    dim: v("--dim", "#888"),
    fg: v("--fg", "#eee"),
    bg: v("--bg", "#000"),
    primary: v("--primary", "#f97316"),
    ok: v("--ok", "#22c55e"),
    warn: v("--warn", "#f59e0b"),
    bad: v("--bad", "#ef4444"),
    param: PARAM_COLOR,
  };
}

/** Parameter changes have their own colour, apart from errors, warnings and arming. */
export const PARAM_COLOR = "#a78bfa";

/** An event or a parameter change drawn on the graph. */
export interface EventMark {
  t: number;
  text: string;
  tone: "ok" | "warn" | "bad" | "dim" | "param";
  /** Named on the graph when there is room (the rest only when pointed at). */
  named: boolean;
}

const MAX_MARKS = 400;

/** The events worth a line on the graph in [t0, t1]: errors, warnings, arming and what the autopilot noted. */
export function eventMarks(events: readonly LogEvent[], t0: number, t1: number): EventMark[] {
  const out: EventMark[] = [];
  for (const e of events) {
    if (e.t < t0 || e.t > t1) continue;
    const sev = eventSeverity(e);
    // The autopilot's chatter stays in the message list.
    if (e.kind === "text" && !sev) continue;
    const arming = e.kind === "armed" || e.kind === "disarmed";
    out.push({ t: e.t, text: eventText(e), tone: sev === 2 ? "bad" : sev === 1 ? "warn" : arming ? "ok" : "dim", named: arming || sev === 2 });
  }
  // A long log full of warnings: only the named ones, or the graph is all lines.
  return out.length > MAX_MARKS ? out.filter((m) => m.named).slice(0, MAX_MARKS) : out;
}

/** As many parameter changes as are named one by one when pointed at; more are counted. */
const NAMED_CHANGES = 3;

/**
 * Parameter changes in [t0, t1] as marks. Changes closer together than a
 * few pixels of the graph are one mark; counters the autopilot keeps itself
 * are left out.
 */
export function paramMarks(changes: readonly ParamChange[], t0: number, t1: number): EventMark[] {
  const near = (t1 - t0) / 250;
  const groups: ParamChange[][] = [];
  for (const c of changes) {
    if (c.counter || c.t < t0 || c.t > t1) continue;
    const g = groups[groups.length - 1];
    if (g && c.t - g[0].t <= near) g.push(c);
    else groups.push([c]);
  }
  const few = groups.length <= 8;
  return groups.map((g) => ({
    t: g[0].t,
    text:
      g.length === 1
        ? changeText(g[0])
        : g.length <= NAMED_CHANGES
          ? g.map(changeText).join(" · ")
          : i18n.t("review.changes.many", { n: g.length, names: [...new Set(g.map((c) => c.name))].slice(0, NAMED_CHANGES).join(", ") }),
    tone: "param",
    named: few && g.length === 1,
  }));
}

/** The mark nearest pixel x, within `reach` pixels. */
export function markAt(marks: readonly EventMark[], x: number, tx: (t: number) => number, reach = 5): EventMark | null {
  let best: EventMark | null = null;
  let bd = reach;
  for (const m of marks) {
    const d = Math.abs(tx(m.t) - x);
    if (d <= bd) {
      bd = d;
      best = m;
    }
  }
  return best;
}

export interface GraphScene {
  w: number;
  h: number;
  info: LogInfo | null;
  plotted: Plotted[];
  view: [number, number];
  /** Hand zoom of each stacked graph's values, from the top. */
  yZoom: readonly YZoom[];
  data: ReadonlyMap<string, Series>;
  /** Full turn of each compass field (360 or 36000), so headings show 0..360. */
  turns: ReadonlyMap<string, number>;
  marks: EventMark[];
  hover?: EventMark | null;
  cursor: number | null;
  /** The moment kept with a click; the cursor's label counts from it. */
  pin: number | null;
  /** The two moments being measured. */
  measure: [number | null, number | null] | null;
  /** The selection being dragged, in pixels; y only for a box, inside the stacked graph `pane`. */
  sel?: { x0: number; x1: number; y0?: number; y1?: number; pane?: number } | null;
}

/** A canvas that can't fit `text` in `max` pixels gets it shortened with "…". */
export function fitText(g: CanvasRenderingContext2D, text: string, max: number): string {
  if (g.measureText(text).width <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (g.measureText(`${text.slice(0, mid)}…`).width <= max) lo = mid;
    else hi = mid - 1;
  }
  return lo ? `${text.slice(0, lo).trimEnd()}…` : "";
}

const MONO = "10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
const SANS = "10px Inter, system-ui, sans-serif";

/** The value range of each axis of each stacked graph, from the top; null for an axis with nothing on it. */
export type DrawnRanges = Record<Axis, [number, number] | null>[];

/** Draw the graph at the context's origin. Returns the value range each axis got. */
export function drawGraph(g: CanvasRenderingContext2D, s: GraphScene, c: Palette): DrawnRanges {
  const { view, info, plotted } = s;
  const hasRight = plotted.some((p) => p.axis === "right");
  const { w: plotW, h: plotH } = plotBox(s.w, s.h, hasRight);
  const boxes = paneBoxes(plotH, paneCount(plotted));
  const last = boxes[boxes.length - 1];
  const bottom = last.top + last.h;
  const tx = (t: number) => M.left + ((t - view[0]) / (view[1] - view[0] || 1)) * plotW;
  const clampX = (x: number) => Math.min(M.left + plotW, Math.max(M.left, x));
  /** A line down every stacked graph, not across the gaps between them. */
  const vline = (x: number, color: string, alpha: number, dash: number[] = []) => {
    g.strokeStyle = color;
    g.globalAlpha = alpha;
    g.lineWidth = 1;
    g.setLineDash(dash);
    g.beginPath();
    for (const b of boxes) {
      g.moveTo(Math.round(x) + 0.5, b.top);
      g.lineTo(Math.round(x) + 0.5, b.top + b.h);
    }
    g.stroke();
    g.setLineDash([]);
    g.globalAlpha = 1;
  };

  // Flight modes: a named band along the top, and a tint behind every graph.
  g.textBaseline = "middle";
  for (const m of info?.modes ?? []) {
    if (m.t1 < view[0] || m.t0 > view[1]) continue;
    const x0 = Math.max(M.left, tx(m.t0));
    const x1 = Math.min(M.left + plotW, tx(m.t1));
    g.fillStyle = modeColor(m.name);
    g.globalAlpha = 0.07;
    for (const b of boxes) g.fillRect(x0, b.top, x1 - x0, b.h);
    g.globalAlpha = 0.85;
    g.fillRect(x0, 3, Math.max(1, x1 - x0), M.top - 4);
    g.globalAlpha = 1;
    if (x1 - x0 > 30) {
      g.font = `600 ${SANS}`;
      g.fillStyle = "rgba(0,0,0,0.8)";
      g.textAlign = "left";
      g.fillText(fitText(g, modeName(m.name, info), x1 - x0 - 8), x0 + 4, 3 + (M.top - 4) / 2 + 0.5);
    }
  }
  g.font = MONO;

  // Time grid: one time axis for every graph, named under the last.
  g.lineWidth = 1;
  g.textAlign = "center";
  g.textBaseline = "top";
  const precise = view[1] - view[0] < 20;
  for (const tt of timeTicks(view[0], view[1], Math.max(2, Math.floor(plotW / 90)))) {
    vline(tx(tt), c.line, 1);
    g.fillStyle = c.dim;
    g.fillText(fmtLogTime(tt, precise), Math.round(tx(tt)) + 0.5, bottom + 4);
  }

  const panes = boxes.map((box, pane) => {
    const zoom = paneZoom(s.yZoom, pane);
    const axes = (["left", "right"] as const).map((axis) => {
      const list = plotted.filter((p) => (p.pane ?? 0) === pane && p.axis === axis);
      // An axis of compass values only fits 0..360 (or 0..36000), north to north.
      const t0 = list.length ? s.turns.get(sid(list[0])) : undefined;
      const turn = t0 && list.every((p) => s.turns.get(sid(p)) === t0) ? t0 : null;
      const fit = rangeOf(
        list.map((p) => s.data.get(sid(p))),
        view[0],
        view[1],
      );
      const range: [number, number] | null = zoom[axis] ?? (fit && turn ? [0, turn] : fit);
      return { axis, list, turn, range, byHand: !!zoom[axis] };
    });
    return { box, axes, low: box.top + box.h };
  });
  for (const { box, axes, low } of panes) {
    for (const a of axes) {
      if (!a.range || !a.list.length) continue;
      const [lo, hi] = a.range;
      const ty = (v: number) => low - ((v - lo) / (hi - lo)) * box.h;
      g.textAlign = a.axis === "left" ? "right" : "left";
      g.textBaseline = "middle";
      const compassTicks = a.turn !== null && !a.byHand;
      const ticks = compassTicks
        ? Array.from({ length: box.h >= 240 ? 9 : 5 }, (_, i) => (i * a.turn!) / (box.h >= 240 ? 8 : 4))
        : niceTicks(lo, hi, Math.max(2, Math.floor(box.h / 40)));
      for (const v of ticks) {
        const y = Math.round(ty(v)) + 0.5;
        // A tick a hair outside a short graph would be written over its neighbour's.
        if (y < box.top - 0.5 || y > low + 0.5) continue;
        if (a.axis === "left") {
          g.strokeStyle = c.line;
          g.beginPath();
          g.moveTo(M.left, y);
          g.lineTo(M.left + plotW, y);
          g.stroke();
        }
        g.fillStyle = a.axis === "left" || a.list.length > 1 ? c.dim : a.list[0].color;
        g.fillText(compassTicks ? `${Math.round(a.turn === 36000 ? v / 100 : v)}°` : fmtVal(v), a.axis === "left" ? M.left - 6 : M.left + plotW + 6, y);
      }
    }
  }
  // Event and parameter lines go under the curves.
  for (const m of s.marks) {
    const x = tx(m.t);
    vline(x, c[m.tone], m === s.hover ? 1 : m.named ? 0.65 : m.tone === "param" ? 0.55 : 0.4, m.tone === "dim" ? [2, 4] : m.tone === "param" ? [4, 3] : []);
    if (m.tone !== "param") continue;
    // A small diamond on the top edge tells a parameter change from an event.
    const r = m === s.hover ? 5 : 4;
    const [mx, my] = [Math.round(x) + 0.5, M.top + 0.5];
    g.fillStyle = c.param;
    g.beginPath();
    g.moveTo(mx, my - r);
    g.lineTo(mx + r, my);
    g.lineTo(mx, my + r);
    g.lineTo(mx - r, my);
    g.closePath();
    g.fill();
  }
  for (const { box, axes, low } of panes) {
    for (const a of axes) {
      if (!a.range || !a.list.length) continue;
      const [lo, hi] = a.range;
      const ty = (v: number) => low - ((v - lo) / (hi - lo)) * box.h;
      g.save();
      g.beginPath();
      g.rect(M.left, box.top, plotW, box.h);
      g.clip();
      g.lineWidth = 1.25;
      g.lineJoin = "round";
      for (const p of a.list) {
        const d = s.data.get(sid(p));
        if (!d) continue;
        g.strokeStyle = p.color;
        g.beginPath();
        // A heading leaves at one edge and comes back at the other where it
        // crosses north, instead of a line straight across the plot. A
        // calculated graph is no heading, whatever its formula reads.
        const turn = s.turns.get(sid(p)) ?? (p.key !== CALC && isCompassLogField(p.field) ? 360 : null);
        let pen = false;
        for (let i = 0; i < d.t.length; i++) {
          const v = d.v[i];
          if (!isFinite(v)) {
            pen = false;
            continue;
          }
          const x = tx(d.t[i]);
          const y = ty(v);
          const cross = turn && pen ? turnWrapCrossing(d.v[i - 1], v, turn) : null;
          if (cross) {
            const xc = tx(d.t[i - 1] + (d.t[i] - d.t[i - 1]) * cross.frac);
            g.lineTo(xc, ty(cross.out));
            g.moveTo(xc, ty(cross.in));
          }
          if (pen) g.lineTo(x, y);
          else g.moveTo(x, y);
          pen = true;
        }
        g.stroke();
      }
      g.restore();
    }
    g.strokeStyle = c.line;
    g.strokeRect(M.left + 0.5, box.top + 0.5, plotW, box.h);
  }

  // Names of the events, in up to two rows at the top, where they fit.
  g.font = SANS;
  g.textAlign = "left";
  g.textBaseline = "middle";
  const rows: [number, number][][] = [[], []];
  const name = (m: EventMark, force: boolean) => {
    const text = fitText(g, m.text, force ? 360 : 170);
    const w = g.measureText(text).width + 8;
    const mx = tx(m.t);
    const x = mx + 3 + w > M.left + plotW ? mx - 3 - w : mx + 3;
    if (x < M.left && !force) return;
    let row = rows.findIndex((r) => r.every(([a, b]) => x > b + 4 || x + w < a - 4));
    if (row < 0) {
      if (!force) return;
      row = 0;
    }
    rows[row].push([x, x + w]);
    const y = M.top + 3 + row * 16;
    g.globalAlpha = force ? 1 : 0.85;
    g.fillStyle = c.bg;
    g.fillRect(Math.max(M.left, x), y, w, 14);
    g.globalAlpha = 1;
    g.fillStyle = m.tone === "dim" ? c.fg : c[m.tone];
    g.fillText(text, Math.max(M.left, x) + 4, y + 7.5);
  };
  if (s.hover) name(s.hover, true);
  for (const tone of ["bad", "ok", "param"] as const) for (const m of s.marks) if (m.named && m.tone === tone && m !== s.hover) name(m, false);
  g.font = MONO;

  // Measured stretch.
  if (s.measure) {
    let [a, b] = s.measure;
    // A is the earlier one, also while a line is dragged past the other.
    if (a !== null && b !== null && a > b) [a, b] = [b, a];
    if (a !== null && b !== null) {
      const x0 = clampX(tx(a));
      const x1 = clampX(tx(b));
      g.fillStyle = c.primary;
      g.globalAlpha = 0.1;
      for (const box of boxes) g.fillRect(x0, box.top, x1 - x0, box.h);
      g.globalAlpha = 1;
    }
    for (const [t, label] of [
      [a, "A"],
      [b, "B"],
    ] as const) {
      if (t === null || t < view[0] || t > view[1]) continue;
      const x = tx(t);
      vline(x, c.primary, 1);
      g.fillStyle = c.primary;
      g.fillRect(Math.round(x) - 7, bottom - 14, 15, 14);
      g.fillStyle = "#fff";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(label, Math.round(x) + 0.5, bottom - 6.5);
    }
  }

  // The kept moment and the cursor, with the value dots and the time.
  const timeLabel = (t: number, text: string, fill: string, ink: string) => {
    const w = g.measureText(text).width + 8;
    const x = Math.max(0, Math.min(Math.round(tx(t)) + 0.5 - w / 2, M.left + plotW - w));
    g.fillStyle = fill;
    g.fillRect(x, bottom + 2, w, 14);
    g.fillStyle = ink;
    g.textAlign = "left";
    g.textBaseline = "top";
    g.fillText(text, x + 4, bottom + 4);
  };
  const seen = (t: number | null): t is number => t !== null && t >= view[0] && t <= view[1];
  const pinned = seen(s.pin) && s.pin !== s.cursor;
  if (pinned) {
    vline(tx(s.pin!), c.fg, 0.45);
    timeLabel(s.pin!, fmtLogTime(s.pin!, true), c.dim, c.bg);
  }
  if (seen(s.cursor)) {
    const x = Math.round(tx(s.cursor)) + 0.5;
    vline(tx(s.cursor), c.fg, 0.7, s.pin === s.cursor ? [] : [3, 3]);
    for (const { box, axes, low } of panes) {
      for (const a of axes) {
        if (!a.range) continue;
        const [lo, hi] = a.range;
        for (const p of a.list) {
          const v = valueAt(s.data.get(sid(p)), s.cursor);
          if (v === null || !isFinite(v)) continue;
          const y = low - ((v - lo) / (hi - lo)) * box.h;
          if (y < box.top || y > low) continue;
          g.fillStyle = p.color;
          g.beginPath();
          g.arc(x, y, 3, 0, Math.PI * 2);
          g.fill();
        }
      }
    }
    const from = s.pin !== null && s.pin !== s.cursor ? ` (${fmtDelta(s.cursor - s.pin)})` : "";
    timeLabel(s.cursor, fmtLogTime(s.cursor, true) + from, c.fg, c.bg);
  }

  if (s.sel) {
    const { sel } = s;
    // A time range reaches over every graph; a box stays in the one it was drawn in.
    const within = sel.y0 === undefined ? { top: M.top, h: bottom - M.top } : boxes[Math.min(sel.pane ?? 0, boxes.length - 1)];
    const clampY = (y: number) => Math.min(within.top + within.h, Math.max(within.top, y));
    const x0 = clampX(Math.min(sel.x0, sel.x1));
    const x1 = clampX(Math.max(sel.x0, sel.x1));
    const y0 = sel.y0 === undefined ? within.top : clampY(Math.min(sel.y0, sel.y1!));
    const y1 = sel.y0 === undefined ? within.top + within.h : clampY(Math.max(sel.y0, sel.y1!));
    g.fillStyle = c.primary;
    g.globalAlpha = 0.14;
    g.fillRect(x0, y0, x1 - x0, y1 - y0);
    g.globalAlpha = 0.9;
    g.strokeStyle = c.primary;
    g.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(x1 - x0), Math.round(y1 - y0));
    g.globalAlpha = 1;
    if (x1 - x0 > 40) {
      const dt = ((x1 - x0) / plotW) * (view[1] - view[0]);
      g.fillStyle = c.primary;
      g.textAlign = "center";
      g.textBaseline = "top";
      g.fillText(`Δ ${fmtLogTime(dt, true)}`, (x0 + x1) / 2, y0 + 4);
    }
  }
  return panes.map(({ axes }) => ({ left: axes[0].list.length ? axes[0].range : null, right: axes[1].list.length ? axes[1].range : null }));
}

/** "+3.4 s", "−1:05.0". */
export function fmtDelta(dt: number): string {
  const sign = dt < 0 ? "−" : "+";
  const a = Math.abs(dt);
  return a < 59.95 ? `${sign}${a.toFixed(a < 1 ? 2 : 1)} s` : `${sign}${fmtLogTime(a, true)}`;
}
