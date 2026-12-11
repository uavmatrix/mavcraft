// The log graph: a canvas plot of the chosen fields on up to two value axes.
// Drag to zoom to a time range, Shift-drag to zoom to a box (time and
// values), scroll to zoom, right/middle/Ctrl/Space-drag to pan, scroll or
// drag on an axis for its values, right-click or Backspace to go back and
// double-click for the whole flight. The hover cursor is shared with the map
// and timeline.
// Data comes decimated for the visible range, so a 100 MB log draws as fast
// as a small one.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Info, Maximize2, MoveVertical, Undo2, X } from "lucide-react";
import {
  api,
  fmtLogTime,
  niceTicks,
  panView,
  rangeOf,
  timeTicks,
  pushZoom,
  useReview,
  valueAt,
  zoomBackStep,
  zoomGesture,
  zoomRange,
  zoomReset,
  zoomTo,
  zoomView,
  type Plotted,
  type Series,
  type LogInfo,
  type YZoom,
} from "../../../lib/review";
import { modeColor } from "./Timeline";
import { compassTurn, isCompassLogField, turnWrapCrossing, wrapCompassSeries } from "../../../lib/angles";

type Axis = "left" | "right";
/** A drag on the graph: what it does and where it started. */
interface Drag {
  kind: "zoomX" | "box" | "pan" | "panY";
  axis?: Axis;
  x0: number;
  y0: number;
  view0: [number, number];
  y0Ranges: Record<Axis, [number, number] | null>;
  yZoom0: YZoom;
  /** Zoom history length before the drag, to undo a cancelled pan. */
  back0: number;
  moved: boolean;
  button: number;
}
/** Pixels a drag must move before it zooms or pans (less is a click). */
const DRAG_MIN = 5;


const M = { top: 10, bottom: 20, left: 52, rightAxis: 52, right: 12 };

function sid(p: { key: string; field: string }) {
  return `${p.key}|${p.field}`;
}

function cssVar(el: Element, name: string, fallback: string) {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

function unitsOf(info: LogInfo | null): Map<string, string | undefined> {
  return new Map(info?.messages.flatMap((m) => m.fields.map((f) => [`${m.key}|${f.name}`, f.unit] as const)) ?? []);
}

function fmtVal(v: number | null): string {
  if (v === null || !isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a >= 1e6 || (a > 0 && a < 1e-3)) return v.toExponential(2);
  if (a >= 1000) return v.toFixed(0);
  if (a >= 100) return v.toFixed(1);
  if (a >= 1) return v.toFixed(2);
  return v.toFixed(4);
}

export function LogGraph() {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const plotted = useReview((s) => s.plotted);
  const view = useReview((s) => s.view);
  const cursor = useReview((s) => s.cursor);
  const set = useReview((s) => s.set);
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const data = useRef(new Map<string, Series>());
  const [rev, setRev] = useState(0);
  const yZoom = useReview((s) => s.yZoom);
  const backCount = useReview((s) => s.zoomBack.length);
  // The selection being dragged, in pixels; y only for a box.
  const [sel, setSel] = useState<{ x0: number; x1: number; y0?: number; y1?: number } | null>(null);
  const [panning, setPanning] = useState(false);
  // Value range each axis was drawn with, for turning pixels into values.
  const drawn = useRef<Record<Axis, [number, number] | null>>({ left: null, right: null });
  // Full turn of each compass field (360 or 36000), so headings show 0..360.
  const turns = useRef(new Map<string, number>());
  const duration = info?.duration_s ?? 1;
  const hasRight = plotted.some((p) => p.axis === "right");
  const plotW = Math.max(10, size.w - M.left - (hasRight ? M.rightAxis : M.right));
  const plotH = Math.max(10, size.h - M.top - M.bottom);
  const tx = (tt: number) => M.left + ((tt - view[0]) / (view[1] - view[0] || 1)) * plotW;
  const xt = (x: number) => view[0] + ((x - M.left) / plotW) * (view[1] - view[0]);
  const clampX = (x: number) => Math.min(M.left + plotW, Math.max(M.left, x));
  const clampY = (y: number) => Math.min(M.top + plotH, Math.max(M.top, y));
  /** The value at pixel row y on an axis drawn with range r. */
  const yv = (r: [number, number], y: number) => r[0] + ((M.top + plotH - y) / plotH) * (r[1] - r[0]);
  /** Which value axis a point is over, if it is beside the plot. */
  const axisAt = (x: number): Axis | null => (x < M.left ? "left" : hasRight && x > M.left + plotW ? "right" : null);

  useEffect(() => {
    const el = wrap.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Fetch the visible range, one request at a time; the latest view wins.
  const inflight = useRef(false);
  const pending = useRef(false);
  useEffect(() => {
    if (!plotted.length || !size.w) return;
    let dead = false;
    const go = async () => {
      if (inflight.current) {
        pending.current = true;
        return;
      }
      inflight.current = true;
      const st = useReview.getState();
      const [a, b] = st.view;
      const list = st.plotted;
      try {
        const res = await api.series(list.map((p) => ({ key: p.key, field: p.field })), a, b, Math.min(8000, Math.round(size.w * 2)));
        const unitOf = unitsOf(st.info);
        list.forEach((p, i) => {
          const s = res[i];
          if (!s) return;
          const turn = compassTurn(p.field, unitOf.get(sid(p)), s.v);
          if (turn) turns.current.set(sid(p), turn);
          else turns.current.delete(sid(p));
          data.current.set(sid(p), turn ? { ...s, v: wrapCompassSeries(s.v, turn) } : s);
        });
        if (!dead) setRev((r) => r + 1);
      } catch {
        /* the log was closed */
      } finally {
        inflight.current = false;
        if (pending.current && !dead) {
          pending.current = false;
          void go();
        }
      }
    };
    const id = requestAnimationFrame(() => void go());
    return () => {
      dead = true;
      cancelAnimationFrame(id);
    };
  }, [plotted, view, size.w]);

  // Draw.
  useEffect(() => {
    const c = canvas.current;
    if (!c || !size.w || !size.h) return;
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(size.w * dpr) || c.height !== Math.round(size.h * dpr)) {
      c.width = Math.round(size.w * dpr);
      c.height = Math.round(size.h * dpr);
    }
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, size.w, size.h);
    const line = cssVar(c, "--line", "#333");
    const dim = cssVar(c, "--dim", "#888");
    const fg = cssVar(c, "--fg", "#eee");
    g.font = "10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

    // Mode strip along the top of the plot.
    for (const m of info?.modes ?? []) {
      if (m.t1 < view[0] || m.t0 > view[1]) continue;
      const x0 = Math.max(M.left, tx(m.t0));
      const x1 = Math.min(M.left + plotW, tx(m.t1));
      g.fillStyle = modeColor(m.name);
      g.globalAlpha = 0.07;
      g.fillRect(x0, M.top, x1 - x0, plotH);
      g.globalAlpha = 0.8;
      g.fillRect(x0, M.top - 3, x1 - x0, 3);
      g.globalAlpha = 1;
    }

    // Time grid.
    g.strokeStyle = line;
    g.fillStyle = dim;
    g.lineWidth = 1;
    g.textAlign = "center";
    g.textBaseline = "top";
    const precise = view[1] - view[0] < 20;
    for (const tt of timeTicks(view[0], view[1], Math.max(2, Math.floor(plotW / 90)))) {
      const x = Math.round(tx(tt)) + 0.5;
      g.beginPath();
      g.moveTo(x, M.top);
      g.lineTo(x, M.top + plotH);
      g.stroke();
      g.fillText(fmtLogTime(tt, precise), x, M.top + plotH + 4);
    }

    const series = (axis: "left" | "right") => plotted.filter((p) => p.axis === axis);
    const axes: { axis: Axis; list: Plotted[]; range: [number, number] | null; turn: number | null }[] = (["left", "right"] as const).map((axis) => {
      const list = series(axis);
      // An axis of compass values only fits 0..360 (or 0..36000), north to north.
      const t0 = list.length ? turns.current.get(sid(list[0])) : undefined;
      const turn = t0 && list.every((p) => turns.current.get(sid(p)) === t0) ? t0 : null;
      const fit = rangeOf(
        list.map((p) => data.current.get(sid(p))),
        view[0],
        view[1],
      );
      return { axis, list, turn, range: yZoom[axis] ?? (fit && turn ? [0, turn] : fit) };
    });
    drawn.current = { left: axes[0].list.length ? axes[0].range : null, right: axes[1].list.length ? axes[1].range : null };
    for (const a of axes) {
      if (!a.range || !a.list.length) continue;
      const [lo, hi] = a.range;
      const ty = (v: number) => M.top + plotH - ((v - lo) / (hi - lo)) * plotH;
      g.textAlign = a.axis === "left" ? "right" : "left";
      g.textBaseline = "middle";
      const compassTicks = a.turn !== null && !yZoom[a.axis];
      const ticks = compassTicks
        ? Array.from({ length: plotH >= 240 ? 9 : 5 }, (_, i) => (i * a.turn!) / (plotH >= 240 ? 8 : 4))
        : niceTicks(lo, hi, Math.max(2, Math.floor(plotH / 40)));
      for (const v of ticks) {
        const y = Math.round(ty(v)) + 0.5;
        if (a.axis === "left") {
          g.strokeStyle = line;
          g.beginPath();
          g.moveTo(M.left, y);
          g.lineTo(M.left + plotW, y);
          g.stroke();
        }
        g.fillStyle = a.axis === "left" || a.list.length > 1 ? dim : a.list[0].color;
        g.fillText(compassTicks ? `${Math.round(a.turn === 36000 ? v / 100 : v)}°` : fmtVal(v), a.axis === "left" ? M.left - 6 : M.left + plotW + 6, y);
      }
      // Lines, clipped to the plot.
      g.save();
      g.beginPath();
      g.rect(M.left, M.top, plotW, plotH);
      g.clip();
      g.lineWidth = 1.25;
      g.lineJoin = "round";
      for (const p of a.list) {
        const s = data.current.get(sid(p));
        if (!s) continue;
        g.strokeStyle = p.color;
        g.beginPath();
        // A heading leaves at one edge and comes back at the other where it
        // crosses north, instead of a line straight across the plot.
        const turn = turns.current.get(sid(p)) ?? (isCompassLogField(p.field) ? 360 : null);
        let pen = false;
        for (let i = 0; i < s.t.length; i++) {
          const v = s.v[i];
          if (!isFinite(v)) {
            pen = false;
            continue;
          }
          const x = tx(s.t[i]);
          const y = ty(v);
          const cross = turn && pen ? turnWrapCrossing(s.v[i - 1], v, turn) : null;
          if (cross) {
            const xc = tx(s.t[i - 1] + (s.t[i] - s.t[i - 1]) * cross.frac);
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
    g.strokeStyle = line;
    g.strokeRect(M.left + 0.5, M.top + 0.5, plotW, plotH);

    // Cursor.
    if (cursor !== null && cursor >= view[0] && cursor <= view[1]) {
      const x = Math.round(tx(cursor)) + 0.5;
      g.strokeStyle = fg;
      g.globalAlpha = 0.6;
      g.setLineDash([3, 3]);
      g.beginPath();
      g.moveTo(x, M.top);
      g.lineTo(x, M.top + plotH);
      g.stroke();
      g.setLineDash([]);
      g.globalAlpha = 1;
      for (const a of axes) {
        if (!a.range) continue;
        const [lo, hi] = a.range;
        for (const p of a.list) {
          const v = valueAt(data.current.get(sid(p)), cursor);
          if (v === null || !isFinite(v)) continue;
          g.fillStyle = p.color;
          g.beginPath();
          g.arc(x, M.top + plotH - ((v - lo) / (hi - lo)) * plotH, 3, 0, Math.PI * 2);
          g.fill();
        }
      }
      const label = fmtLogTime(cursor, true);
      const w = g.measureText(label).width + 8;
      g.fillStyle = fg;
      g.fillRect(Math.min(x - w / 2, M.left + plotW - w), M.top + plotH + 2, w, 14);
      g.fillStyle = cssVar(c, "--bg", "#000");
      g.textAlign = "center";
      g.textBaseline = "top";
      g.fillText(label, Math.min(x, M.left + plotW - w / 2), M.top + plotH + 4);
    }
    if (sel) {
      const primary = cssVar(c, "--primary", "#f97316");
      const x0 = clampX(Math.min(sel.x0, sel.x1));
      const x1 = clampX(Math.max(sel.x0, sel.x1));
      const y0 = sel.y0 === undefined ? M.top : clampY(Math.min(sel.y0, sel.y1!));
      const y1 = sel.y0 === undefined ? M.top + plotH : clampY(Math.max(sel.y0, sel.y1!));
      g.fillStyle = primary;
      g.globalAlpha = 0.14;
      g.fillRect(x0, y0, x1 - x0, y1 - y0);
      g.globalAlpha = 0.9;
      g.strokeStyle = primary;
      g.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(x1 - x0), Math.round(y1 - y0));
      g.globalAlpha = 1;
      if (x1 - x0 > 40) {
        const label = `Δ ${fmtLogTime(xt(x1) - xt(x0), true)}`;
        g.fillStyle = primary;
        g.textAlign = "center";
        g.textBaseline = "top";
        g.fillText(label, (x0 + x1) / 2, y0 + 4);
      }
    }
  });

  const pos = (e: { clientX: number; clientY: number }) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  /** Zoom the value axis (or both, with no axis) by `factor` around pixel row y. */
  const zoomY = (axis: Axis | null, y: number, factor: number) => {
    const st = useReview.getState();
    const next: YZoom = { ...st.yZoom };
    for (const a of axis ? [axis] : (["left", "right"] as const)) {
      const r = drawn.current[a];
      if (r) next[a] = zoomRange(r, yv(r, y), factor);
    }
    st.set({ yZoom: next });
  };

  // Wheel: zoom time at the pointer; Shift or sideways scrolls move along;
  // Alt, or the pointer over an axis, zooms values.
  useEffect(() => {
    const c = canvas.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const st = useReview.getState();
      const { x, y } = pos(e);
      const span = st.view[1] - st.view[0];
      const factor = Math.pow(1.0015, e.deltaY);
      zoomGesture();
      const axis = axisAt(x);
      if (axis || e.altKey) {
        zoomY(axis, y, factor);
        return;
      }
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const d = (e.shiftKey ? e.deltaY : e.deltaX) || e.deltaY;
        st.set({ view: panView(st.view, (d / plotW) * span, duration) });
        return;
      }
      const at = st.view[0] + ((clampX(x) - M.left) / plotW) * span;
      st.set({ view: zoomView(st.view, at, factor, duration) });
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  });

  const drag = useRef<Drag | null>(null);
  const space = useRef(false);
  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    wrap.current?.focus({ preventScroll: true });
    const { x, y } = pos(e);
    const axis = axisAt(x);
    const panBtn = e.button === 1 || e.button === 2 || (e.button === 0 && (e.ctrlKey || e.metaKey || space.current));
    if (e.button !== 0 && !panBtn) return;
    if (e.button === 1) e.preventDefault();
    const st = useReview.getState();
    drag.current = {
      kind: axis && e.button === 0 ? "panY" : panBtn ? "pan" : e.shiftKey ? "box" : "zoomX",
      axis: axis ?? undefined,
      x0: x,
      y0: y,
      view0: st.view,
      y0Ranges: { ...drawn.current },
      yZoom0: st.yZoom,
      back0: st.zoomBack.length,
      moved: false,
      button: e.button,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = pos(e);
    const d = drag.current;
    if (d) {
      if (!d.moved && Math.hypot(x - d.x0, y - d.y0) > DRAG_MIN) {
        d.moved = true;
        if (d.kind === "pan" || d.kind === "panY") {
          pushZoom();
          setPanning(true);
        }
      }
      if (d.moved) {
        if (d.kind === "zoomX") setSel({ x0: d.x0, x1: x });
        else if (d.kind === "box") setSel({ x0: d.x0, x1: x, y0: d.y0, y1: y });
        else {
          const next: YZoom = { ...d.yZoom0 };
          // Values follow the pointer on an axis being dragged, and on axes already zoomed by hand.
          for (const a of ["left", "right"] as const) {
            const r = d.y0Ranges[a];
            if (!r || (d.kind === "panY" ? d.axis !== a : !d.yZoom0[a])) continue;
            const dv = ((y - d.y0) / plotH) * (r[1] - r[0]);
            next[a] = [r[0] + dv, r[1] + dv];
          }
          const patch: { yZoom: YZoom; view?: [number, number] } = { yZoom: next };
          if (d.kind === "pan") patch.view = panView(d.view0, ((d.x0 - x) / plotW) * (d.view0[1] - d.view0[0]), duration);
          set(patch);
        }
      }
    }
    if (x >= M.left && x <= M.left + plotW) set({ cursor: xt(x) });
  };
  const finish = (cancel = false) => {
    const d = drag.current;
    drag.current = null;
    setSel(null);
    setPanning(false);
    if (!d) return;
    if (cancel) {
      // A cancelled pan puts the ranges and Back history as they were.
      if (d.moved && (d.kind === "pan" || d.kind === "panY")) {
        const st = useReview.getState();
        st.set({ view: d.view0, yZoom: d.yZoom0, zoomBack: st.zoomBack.slice(0, d.back0) });
      }
      return;
    }
    if (!d.moved) {
      // A right-click without a drag goes back one zoom.
      if (d.button === 2) zoomBackStep();
      return;
    }
    if (d.kind !== "zoomX" && d.kind !== "box") return;
    const st = useReview.getState();
    const last = sel;
    if (!last) return;
    const patch: { view?: [number, number]; yZoom?: YZoom } = {};
    const xa = clampX(Math.min(last.x0, last.x1));
    const xb = clampX(Math.max(last.x0, last.x1));
    if (xb - xa > DRAG_MIN) {
      let a = xt(xa);
      let b = xt(xb);
      if (b - a < 0.05) [a, b] = [(a + b) / 2 - 0.025, (a + b) / 2 + 0.025];
      patch.view = [Math.max(0, a), Math.min(duration, b)];
    }
    const ya = last.y0 === undefined ? 0 : clampY(Math.min(last.y0, last.y1!));
    const yb = last.y0 === undefined ? 0 : clampY(Math.max(last.y0, last.y1!));
    if (d.kind === "box" && yb - ya > DRAG_MIN) {
      const next: YZoom = { ...st.yZoom };
      for (const a of ["left", "right"] as const) {
        const r = drawn.current[a];
        if (r) next[a] = [yv(r, yb), yv(r, ya)];
      }
      patch.yZoom = next;
    }
    if (patch.view || patch.yZoom) zoomTo(patch);
  };

  const onKey = (e: React.KeyboardEvent) => {
    const st = useReview.getState();
    const span = st.view[1] - st.view[0];
    const mid = st.cursor !== null && st.cursor >= st.view[0] && st.cursor <= st.view[1] ? st.cursor : st.view[0] + span / 2;
    // Keys on the graph's own buttons (Space, Enter) keep their usual meaning.
    if (e.target !== e.currentTarget) return;
    const k = e.key;
    if (k === " ") space.current = true;
    else if (k === "Escape") finish(true);
    else if (k === "Backspace" || ((e.ctrlKey || e.metaKey) && k.toLowerCase() === "z") || (e.altKey && k === "ArrowLeft")) zoomBackStep();
    else if (k === "Home" || k === "0") zoomReset();
    else if (k === "ArrowLeft" || k === "ArrowRight") {
      zoomGesture();
      st.set({ view: panView(st.view, (k === "ArrowLeft" ? -0.15 : 0.15) * span * (e.shiftKey ? 4 : 1), duration) });
    } else if (k === "+" || k === "=" || k === "-" || k === "_") {
      zoomGesture();
      st.set({ view: zoomView(st.view, mid, k === "-" || k === "_" ? 1.5 : 1 / 1.5, duration) });
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const onDouble = (e: React.MouseEvent) => {
    const axis = axisAt(pos(e).x);
    if (axis) zoomTo({ yZoom: { ...useReview.getState().yZoom, [axis]: null } });
    else zoomReset();
  };

  const remove = (p: Plotted) => set({ plotted: plotted.filter((x) => x !== p) });
  const flip = (p: Plotted) => set({ plotted: plotted.map((x) => (x === p ? { ...x, axis: x.axis === "left" ? "right" : "left" } : x)) });
  const units = unitsOf(info);
  const yManual = !!(yZoom.left || yZoom.right);
  const atStart = view[0] <= 0 && view[1] >= duration && !yManual;
  void rev;

  return (
    <div
      ref={wrap}
      tabIndex={0}
      className="relative flex-1 min-h-0 select-none outline-none"
      onKeyDown={onKey}
      onKeyUp={(e) => {
        if (e.key === " ") space.current = false;
      }}
      onBlur={() => (space.current = false)}
    >
      <canvas
        ref={canvas}
        className={`absolute inset-0 w-full h-full touch-none ${panning ? "cursor-grabbing" : "cursor-crosshair"}`}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={() => finish()}
        onPointerCancel={() => finish(true)}
        onContextMenu={(e) => e.preventDefault()}
        onDoubleClick={onDouble}
      />
      {plotted.length > 0 && (
        <div className="absolute top-3 flex items-center gap-0.5" style={{ insetInlineEnd: (hasRight ? M.rightAxis : M.right) + 6 }}>
          {yManual && (
            <button className="btn btn-ghost h-6 px-1.5 text-[11px] bg-bg/80" title={t("review.graph.fitYTip")} onClick={() => zoomTo({ yZoom: { left: null, right: null } })}>
              <MoveVertical size={12} />
              {t("review.graph.fitY")}
            </button>
          )}
          <button className="btn btn-ghost h-6 px-1.5 text-[11px] bg-bg/80" title={t("review.graph.backTip")} disabled={backCount === 0} onClick={() => zoomBackStep()}>
            <Undo2 size={12} />
            {t("review.graph.back")}
          </button>
          <button className="btn btn-ghost h-6 w-6 px-0 bg-bg/80" title={t("review.graph.resetTip")} aria-label={t("review.graph.resetTip")} disabled={atStart} onClick={() => zoomReset()}>
            <Maximize2 size={12} />
          </button>
          <div className="relative group">
            <button className="btn btn-ghost h-6 w-6 px-0 bg-bg/80" aria-label={t("review.graph.help.title")}>
              <Info size={12} />
            </button>
            <div className="hidden group-hover:block group-focus-within:block absolute end-0 top-7 z-10 w-[290px] rounded border border-line bg-panel shadow-lg p-2 text-[11px] leading-[17px]">
              <div className="font-medium mb-1">{t("review.graph.help.title")}</div>
              {(["drag", "box", "wheel", "values", "pan", "back", "keys"] as const).map((k) => (
                <div key={k} className="text-muted">
                  {t(`review.graph.help.${k}`)}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {plotted.length === 0 ? (
        <div className="absolute inset-0 flex items-center justify-center text-[12px] text-dim pointer-events-none">{t("review.graph.empty")}</div>
      ) : (
        <div className="absolute start-[60px] top-3 flex flex-col gap-0.5 max-w-[60%] pointer-events-none">
          {plotted.map((p) => {
            const v = cursor === null ? null : valueAt(data.current.get(sid(p)), cursor);
            const unit = units.get(sid(p));
            return (
              <div key={sid(p)} className="group flex items-center gap-1.5 text-[11px] leading-4 bg-bg/80 rounded px-1.5 pointer-events-auto">
                <i className="w-2.5 h-0.5 rounded-full shrink-0" style={{ background: p.color }} />
                <span className="text-muted truncate">
                  {p.key}.{p.field}
                </span>
                <span className="num text-fg">{fmtVal(v)}</span>
                {unit && <span className="text-dim">{unit}</span>}
                <button className="text-[10px] text-dim hover:text-fg px-0.5 opacity-60 group-hover:opacity-100" title={t("review.graph.axisFlip")} onClick={() => flip(p)}>
                  {p.axis === "left" ? "L" : "R"}
                </button>
                <button className="text-dim hover:text-fg opacity-0 group-hover:opacity-100" title={t("review.graph.remove")} onClick={() => remove(p)}>
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
