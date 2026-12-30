// The log graph: a canvas plot of the chosen fields on up to two value axes,
// in one graph or several stacked on the same time axis, with calculated
// graphs (FormulaBar.tsx) beside the logged fields.
// Drag to zoom to a time range, Shift-drag to zoom to a box (time and
// values), scroll to zoom, right/middle/Ctrl/Space-drag to pan, scroll or
// drag on an axis for its values, right-click or Backspace to go back and
// double-click for the whole flight. A click keeps the cursor there; the
// measure tool takes two clicks. The hover cursor is shared with the map
// and timeline. The drawing itself is graphDraw.ts.
// Data comes decimated for the visible range, so a 100 MB log draws as fast
// as a small one.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Info, Maximize2, MoveVertical, Rows3, Ruler, Sigma, Square, Undo2, X } from "lucide-react";
import {
  anyYZoom,
  api,
  CALC,
  closeFormula,
  cursorHome,
  fmtLogTime,
  joinPanes,
  MAX_PANES,
  movePane,
  openFormula,
  packPanes,
  paneCount,
  paneZoom,
  panView,
  pinAt,
  placeMeasure,
  plotName,
  pushZoom,
  splitPanes,
  useFormulaBar,
  useReview,
  valueAt,
  withPaneZoom,
  zoomBackStep,
  zoomGesture,
  zoomRange,
  zoomReset,
  setPlotted,
  zoomTo,
  zoomView,
  type LogInfo,
  type Measure,
  type Plotted,
  type Series,
  type YZoom,
} from "../../../lib/review";
import { useReviewLayout } from "../../../lib/reviewLayout";
import { deltaOf, onPage } from "./picture";
import { compassTurn, wrapCompassSeries } from "../../../lib/angles";
import { drawGraph, eventMarks, fmtDelta, fmtVal, M, markAt, paletteOf, paneAt, paneBoxes, paramMarks, plotBox, sid, type Axis, type DrawnRanges, type EventMark, type PaneBox } from "./graphDraw";
import { FormulaBar } from "./FormulaBar";

/** A drag on the graph: what it does and where it started. */
interface Drag {
  kind: "zoomX" | "box" | "pan" | "panY" | "mark";
  /** Which measured moment is being moved. */
  mark?: 0 | 1;
  axis?: Axis;
  /** The stacked graph it started in. */
  pane: number;
  x0: number;
  y0: number;
  view0: [number, number];
  y0Ranges: DrawnRanges;
  yZoom0: YZoom[];
  /** Zoom history length before the drag, to undo a cancelled pan. */
  back0: number;
  moved: boolean;
  button: number;
}
/** Pixels a drag must move before it zooms or pans (less is a click). */
const DRAG_MIN = 5;

function unitsOf(info: LogInfo | null): Map<string, string | undefined> {
  return new Map(info?.messages.flatMap((m) => m.fields.map((f) => [`${m.key}|${f.name}`, f.unit] as const)) ?? []);
}

const NO_MARKS: EventMark[] = [];
const NOT_MEASURED: { of: Plotted[]; rows: (Measure | null)[] } = { of: [], rows: [] };

/** `lead` (a phone): goes before the graph's buttons, and the field names get a row of their own under both. */
export function LogGraph({ lead }: { lead?: React.ReactNode }) {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const plotted = useReview((s) => s.plotted);
  const view = useReview((s) => s.view);
  const cursor = useReview((s) => s.cursor);
  const pin = useReview((s) => s.pin);
  const measure = useReview((s) => s.measure);
  const showMarks = useReviewLayout((s) => s.marks);
  const showParams = useReviewLayout((s) => s.paramMarks);
  const changes = useReview((s) => s.changes);
  const formulaOpen = useFormulaBar((s) => s.open);
  const set = useReview((s) => s.set);
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const data = useRef(new Map<string, Series>());
  const [rev, setRev] = useState(0);
  const yZoom = useReview((s) => s.yZoom);
  const backCount = useReview((s) => s.zoomBack.length);
  // The selection being dragged, in pixels; y only for a box.
  const [sel, setSel] = useState<{ x0: number; x1: number; y0?: number; y1?: number; pane?: number } | null>(null);
  const [panning, setPanning] = useState(false);
  // Value range each axis of each stacked graph was drawn with, for turning pixels into values.
  const drawn = useRef<DrawnRanges>([]);
  // Full turn of each compass field (360 or 36000), so headings show 0..360.
  const turns = useRef(new Map<string, number>());
  const duration = info?.duration_s ?? 1;
  const hasRight = plotted.some((p) => p.axis === "right");
  const { w: plotW, h: plotH } = plotBox(size.w, size.h, hasRight);
  const tx = (tt: number) => M.left + ((tt - view[0]) / (view[1] - view[0] || 1)) * plotW;
  const xt = (x: number) => view[0] + ((x - M.left) / plotW) * (view[1] - view[0]);
  const clampX = (x: number) => Math.min(M.left + plotW, Math.max(M.left, x));
  const panes = paneCount(plotted);
  const boxes = paneBoxes(plotH, panes);
  const boxOf = (pane: number): PaneBox => boxes[Math.min(pane, boxes.length - 1)];
  const clampY = (y: number, b: PaneBox) => Math.min(b.top + b.h, Math.max(b.top, y));
  /** The value at pixel row y on an axis of the stacked graph `b`, drawn with range r. */
  const yv = (r: [number, number], y: number, b: PaneBox) => r[0] + ((b.top + b.h - y) / b.h) * (r[1] - r[0]);
  /** Which value axis a point is over, if it is beside the plot. */
  const axisAt = (x: number): Axis | null => (x < M.left ? "left" : hasRight && x > M.left + plotW ? "right" : null);

  useEffect(() => {
    const el = wrap.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Fetch the visible range, one request at a time; the latest view wins.
  // A request that was running when the view changed again is followed by
  // one for the newest view, so the graph never stays on an older range.
  const inflight = useRef(false);
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!plotted.length || !size.w) return;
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
          // A calculated graph is no heading, whatever its formula reads.
          const turn = p.key === CALC ? null : compassTurn(p.field, unitOf.get(sid(p)), s.v);
          if (turn) turns.current.set(sid(p), turn);
          else turns.current.delete(sid(p));
          data.current.set(sid(p), turn ? { ...s, v: wrapCompassSeries(s.v, turn) } : s);
        });
        if (mounted.current) setRev((r) => r + 1);
      } catch {
        /* the log was closed */
      } finally {
        inflight.current = false;
        if (pending.current && mounted.current) {
          pending.current = false;
          void go();
        }
      }
    };
    const id = requestAnimationFrame(() => void go());
    return () => cancelAnimationFrame(id);
  }, [plotted, view, size.w]);

  // Events and parameter changes in view, and the one under the pointer.
  const marks = useMemo(() => {
    const ev = showMarks && info ? eventMarks(info.events, view[0], view[1]) : NO_MARKS;
    const pm = showParams && changes.length ? paramMarks(changes, view[0], view[1]) : NO_MARKS;
    return pm.length ? [...ev, ...pm] : ev;
  }, [showMarks, showParams, info, changes, view]);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const hover = hoverX === null ? null : markAt(marks, hoverX, tx);

  // What the fields did between the two measured moments.
  // Kept with the fields they are of: a removed field must not leave its numbers on the next one's row.
  const [got, setGot] = useState<{ of: Plotted[]; rows: (Measure | null)[] }>(NOT_MEASURED);
  const measured = got.of === plotted ? got.rows : NOT_MEASURED.rows;
  const [mA, mB] = measure ?? [null, null];
  const spanned = mA !== null && mB !== null;
  useEffect(() => {
    if (!spanned || !plotted.length) return setGot(NOT_MEASURED);
    let dead = false;
    // Not on every step of a line being dragged.
    const id = setTimeout(() => {
      api.measure(plotted.map((p) => ({ key: p.key, field: p.field })), Math.min(mA, mB), Math.max(mA, mB)).then(
        (r) => {
          if (dead) return;
          // Headings as the graph shows them, 0 to 360. Lowest, highest and
          // average mean nothing where they cross north.
          setGot({
            of: plotted,
            rows: r.map((m, i) => {
              const turn = turns.current.get(sid(plotted[i]));
              if (!m || !turn) return m;
              const [a, b] = wrapCompassSeries([m.a ?? NaN, m.b ?? NaN], turn);
              return { ...m, a: isFinite(a) ? a : null, b: isFinite(b) ? b : null, min: null, max: null, mean: null };
            }),
          });
        },
        // The log was closed, or the numbers can't be read: no old ones under the new times.
        () => !dead && setGot(NOT_MEASURED),
      );
    }, 60);
    return () => {
      dead = true;
      clearTimeout(id);
    };
  }, [spanned, mA, mB, plotted, rev]);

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
    drawn.current = drawGraph(
      g,
      { w: size.w, h: size.h, info, plotted, view, yZoom, data: data.current, turns: turns.current, marks, hover, cursor, pin, measure, sel },
      paletteOf(c),
    );
  });
  // A saved picture draws the same graph (picture.ts).
  useEffect(() => {
    const me = { size, data: data.current, turns: turns.current, measured };
    onPage.graph = me;
    return () => {
      if (onPage.graph === me) onPage.graph = null;
    };
  }, [size, measured]);

  const pos = (e: { clientX: number; clientY: number }) => {
    const c = canvas.current!;
    const r = c.getBoundingClientRect();
    // Under the interface scale the pointer is in screen pixels, the graph in its own.
    const k = c.clientWidth / (r.width || 1);
    return { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k };
  };
  /** Zoom the value axis (or both, with no axis) of the stacked graph at pixel row y by `factor` around it. */
  const zoomY = (axis: Axis | null, y: number, factor: number) => {
    const st = useReview.getState();
    const pane = paneAt(boxes, y);
    const patch: Partial<YZoom> = {};
    for (const a of axis ? [axis] : (["left", "right"] as const)) {
      const r = drawn.current[pane]?.[a];
      if (r) patch[a] = zoomRange(r, yv(r, y, boxOf(pane)), factor);
    }
    st.set({ yZoom: withPaneZoom(st.yZoom, pane, patch) });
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

  /** The measured moment whose line is at pixel x. */
  const markLineAt = (x: number): 0 | 1 | null => {
    const near = ([mA, mB] as const).map((t) => (t === null ? Infinity : Math.abs(tx(t) - x)));
    const i = near[0] <= near[1] ? 0 : 1;
    return near[i] <= 5 ? i : null;
  };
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
    const mark = e.button === 0 && !panBtn && !axis ? markLineAt(x) : null;
    drag.current = {
      kind: axis && e.button === 0 ? "panY" : panBtn ? "pan" : mark !== null ? "mark" : e.shiftKey ? "box" : "zoomX",
      mark: mark ?? undefined,
      axis: axis ?? undefined,
      pane: paneAt(boxes, y),
      x0: x,
      y0: y,
      view0: st.view,
      y0Ranges: drawn.current,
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
        if (d.kind === "mark") {
          const next: [number | null, number | null] = [mA, mB];
          next[d.mark!] = Math.min(duration, Math.max(0, xt(clampX(x))));
          set({ measure: next });
        } else if (d.kind === "zoomX") setSel({ x0: d.x0, x1: x });
        else if (d.kind === "box") setSel({ x0: d.x0, x1: x, y0: d.y0, y1: y, pane: d.pane });
        else {
          let next = d.yZoom0;
          // Values follow the pointer on an axis being dragged, and on axes already zoomed by hand.
          d.y0Ranges.forEach((ranges, pane) => {
            for (const a of ["left", "right"] as const) {
              const r = ranges[a];
              if (!r || (d.kind === "panY" ? d.axis !== a || d.pane !== pane : !paneZoom(d.yZoom0, pane)[a])) continue;
              const dv = ((y - d.y0) / boxOf(pane).h) * (r[1] - r[0]);
              next = withPaneZoom(next, pane, { [a]: [r[0] + dv, r[1] + dv] });
            }
          });
          const patch: { yZoom: YZoom[]; view?: [number, number] } = { yZoom: next };
          if (d.kind === "pan") patch.view = panView(d.view0, ((d.x0 - x) / plotW) * (d.view0[1] - d.view0[0]), duration);
          set(patch);
        }
      }
    }
    const inside = x >= M.left && x <= M.left + plotW;
    if (inside) set({ cursor: xt(x) });
    setHoverX(inside && !d?.moved ? x : null);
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
      else if (d.kind === "zoomX" && d.x0 >= M.left && d.x0 <= M.left + plotW) {
        const t = xt(d.x0);
        if (measure) set({ measure: placeMeasure(measure, t) });
        // Click keeps the cursor here; click the kept line again to let it go.
        else pinAt(pin !== null && Math.abs(tx(pin) - d.x0) <= 4 ? null : hover ? hover.t : t);
      }
      return;
    }
    if (d.kind !== "zoomX" && d.kind !== "box") return;
    const st = useReview.getState();
    const last = sel;
    if (!last) return;
    const patch: { view?: [number, number]; yZoom?: YZoom[] } = {};
    const xa = clampX(Math.min(last.x0, last.x1));
    const xb = clampX(Math.max(last.x0, last.x1));
    if (xb - xa > DRAG_MIN) {
      let a = xt(xa);
      let b = xt(xb);
      if (b - a < 0.05) [a, b] = [(a + b) / 2 - 0.025, (a + b) / 2 + 0.025];
      patch.view = [Math.max(0, a), Math.min(duration, b)];
    }
    const box = boxOf(d.pane);
    const ya = last.y0 === undefined ? 0 : clampY(Math.min(last.y0, last.y1!), box);
    const yb = last.y0 === undefined ? 0 : clampY(Math.max(last.y0, last.y1!), box);
    if (d.kind === "box" && yb - ya > DRAG_MIN) {
      const zoomed: Partial<YZoom> = {};
      for (const a of ["left", "right"] as const) {
        const r = drawn.current[d.pane]?.[a];
        if (r) zoomed[a] = [yv(r, yb, box), yv(r, ya, box)];
      }
      patch.yZoom = withPaneZoom(st.yZoom, d.pane, zoomed);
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
    else if (k === "Escape") {
      // First the drag, then the measure tool; otherwise it's the page's (full screen).
      if (drag.current) finish(true);
      else if (measure) set({ measure: null });
      else return;
    }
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
    const { x, y } = pos(e);
    const axis = axisAt(x);
    if (axis) zoomTo({ yZoom: withPaneZoom(useReview.getState().yZoom, paneAt(boxes, y), { [axis]: null }) });
    // Two quick clicks while measuring are two moments, not "whole flight".
    else if (!measure) {
      pinAt(null);
      zoomReset();
    }
  };

  // Graphs move up when one empties, so their hand zooms would land on the wrong one.
  const arrange = setPlotted;
  const remove = (p: Plotted) => arrange(packPanes(plotted.filter((x) => x !== p)));
  const flip = (p: Plotted) => set({ plotted: plotted.map((x) => (x === p ? { ...x, axis: x.axis === "left" ? "right" : "left" } : x)) });
  const units = unitsOf(info);
  const yManual = anyYZoom(yZoom);
  // In the order the graphs are stacked, so a line's name sits with its graph's.
  const legend = panes > 1 ? [...plotted].sort((a, b) => (a.pane ?? 0) - (b.pane ?? 0)) : plotted;
  const atStart = view[0] <= 0 && view[1] >= duration && !yManual;
  void rev;

  const btn = "btn btn-ghost h-6 px-1.5 text-[11px]";

  return (
    <div
      className="flex-1 min-h-0 min-w-0 flex flex-col select-none"
      data-review-graph
    >
      {/* The fields and the graph's buttons sit above the plot, never over the curves. */}
      <div className={`shrink-0 flex ps-2 pe-1.5 pt-1 ${lead ? "flex-col-reverse" : "items-start gap-2"}`}>
        <div className="flex-1 min-w-0 flex flex-wrap gap-x-1 gap-y-0.5 max-h-[92px] overflow-y-auto py-[3px]" data-legend>
          {legend.map((p) => {
            const v = cursor === null ? null : valueAt(data.current.get(sid(p)), cursor);
            const unit = p.key === CALC ? undefined : units.get(sid(p));
            const pane = p.pane ?? 0;
            const calc = p.key === CALC;
            return (
              <div
                key={sid(p)}
                className="group flex items-center gap-1.5 text-[11px] leading-4 rounded px-1.5 min-w-0 max-w-full hover:bg-raised"
              >
                <i className="w-2.5 h-[3px] rounded-full shrink-0" style={{ background: p.color }} />
                {calc ? (
                  <button className="text-muted hover:text-fg truncate max-w-[36ch] text-start num" title={t("review.formula.change", { formula: p.field })} onClick={() => openFormula(p.field, p.field)} data-formula-chip>
                    {plotName(p)}
                  </button>
                ) : (
                  <span className="text-muted truncate" title={plotName(p)}>
                    {plotName(p)}
                  </span>
                )}
                {/* A steady width, so the row doesn't dance while the cursor moves. */}
                <span className="num text-fg min-w-[7ch] text-end">{fmtVal(v)}</span>
                {unit && <span className="text-dim">{unit}</span>}
                <button className="text-[10px] text-dim hover:text-fg px-0.5" title={t("review.graph.axisFlip")} aria-label={t("review.graph.axisFlip")} onClick={() => flip(p)}>
                  {p.axis === "left" ? "L" : "R"}
                </button>
                <button
                  className="text-[10px] text-dim hover:text-fg px-0.5 num"
                  title={t("review.stack.move", { n: pane + 1 })}
                  aria-label={t("review.stack.move", { n: pane + 1 })}
                  onClick={() => arrange(movePane(plotted, p))}
                  data-pane-move
                >
                  ↓{panes > 1 ? pane + 1 : ""}
                </button>
                <button className="text-dim hover:text-fg opacity-50 group-hover:opacity-100" title={t("review.graph.remove")} aria-label={t("review.graph.remove")} onClick={() => remove(p)}>
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
        <div className="shrink-0 flex items-center gap-0.5">
          {lead}
          {lead && <span className="flex-1" />}
          {yManual && (
            <button className={btn} title={t("review.graph.fitYTip")} onClick={() => zoomTo({ yZoom: [] })}>
              <MoveVertical size={12} />
              {t("review.graph.fitY")}
            </button>
          )}
          <button
            className={`${btn} ${formulaOpen ? "bg-primary/15 text-primary" : ""}`}
            title={t("review.formula.tip")}
            aria-pressed={formulaOpen}
            onClick={() => (formulaOpen ? closeFormula() : openFormula())}
            data-formula-button
          >
            <Sigma size={12} />
            {t("review.formula.button")}
          </button>
          {plotted.length > 1 && (
            <button
              className={`btn btn-ghost h-6 w-6 px-0 ${panes > 1 ? "bg-primary/15 text-primary" : ""}`}
              title={t(panes > 1 ? "review.stack.joinTip" : "review.stack.splitTip", { max: MAX_PANES })}
              aria-label={t(panes > 1 ? "review.stack.joinTip" : "review.stack.splitTip", { max: MAX_PANES })}
              aria-pressed={panes > 1}
              onClick={() => arrange(panes > 1 ? joinPanes(plotted) : splitPanes(plotted, (p) => (p.key === CALC ? undefined : units.get(sid(p)))))}
              data-stack-button
            >
              {panes > 1 ? <Square size={12} /> : <Rows3 size={12} />}
            </button>
          )}
          {plotted.length > 0 && (
            <>
              <button className="btn btn-ghost h-6 w-6 px-0" title={t("review.graph.backTip")} aria-label={t("review.graph.back")} disabled={backCount === 0} onClick={() => zoomBackStep()}>
                <Undo2 size={12} />
              </button>
              <button className="btn btn-ghost h-6 w-6 px-0" title={t("review.graph.resetTip")} aria-label={t("review.graph.resetTip")} disabled={atStart} onClick={() => zoomReset()}>
                <Maximize2 size={12} />
              </button>
              <button
                className={`btn btn-ghost h-6 w-6 px-0 ${measure ? "bg-primary/15 text-primary" : ""}`}
                title={t("review.measure.tip")}
                aria-label={t("review.measure.tip")}
                aria-pressed={!!measure}
                onClick={() => set({ measure: measure ? null : [null, null] })}
                data-measure
              >
                <Ruler size={12} />
              </button>
            </>
          )}
          <GraphHelp />
        </div>
      </div>
      {formulaOpen && <FormulaBar />}
      {measure && plotted.length > 0 && <MeasureTable measure={measure} plotted={plotted} measured={measured} turns={turns.current} />}
      <div
        ref={wrap}
        tabIndex={0}
        className="relative flex-1 min-h-0 outline-none"
        onKeyDown={onKey}
        onKeyUp={(e) => {
          if (e.key === " ") space.current = false;
        }}
        onBlur={() => (space.current = false)}
      >
        <canvas
          ref={canvas}
          className={`absolute inset-0 w-full h-full touch-none ${
            panning ? "cursor-grabbing" : hoverX !== null && markLineAt(hoverX) !== null ? "cursor-col-resize" : "cursor-crosshair"
          }`}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={() => finish()}
          onPointerCancel={() => finish(true)}
          onPointerLeave={() => {
            setHoverX(null);
            if (!drag.current) cursorHome();
          }}
          onContextMenu={(e) => e.preventDefault()}
          onDoubleClick={onDouble}
        />
        {plotted.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center px-6 text-center text-[12px] text-dim pointer-events-none">{t("review.graph.empty")}</div>
        )}
      </div>
    </div>
  );
}

/** What the mouse and the keys do, opened with a click. */
function GraphHelp() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);
  return (
    <div ref={box} className="relative">
      <button className="btn btn-ghost h-6 w-6 px-0" title={t("review.graph.help.title")} aria-label={t("review.graph.help.title")} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Info size={12} />
      </button>
      {open && (
        <div className="absolute end-0 top-7 z-20 w-[min(310px,80vw)] rounded-md border border-line bg-panel shadow-lg p-2.5 text-[11px] leading-[17px]">
          <div className="font-medium mb-1">{t("review.graph.help.title")}</div>
          {(["pin", "drag", "box", "wheel", "values", "pan", "back", "keys", "page", "stack", "formula", "params"] as const).map((k) => (
            <div key={k} className="text-muted">
              {t(`review.graph.help.${k}`)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Each field at A and B, the change, and its lowest, average and highest in between. */
function MeasureTable({ measure, plotted, measured, turns }: { measure: [number | null, number | null]; plotted: Plotted[]; measured: (Measure | null)[]; turns: ReadonlyMap<string, number> }) {
  const { t } = useTranslation();
  const [a, b] = measure;
  if (a === null || b === null)
    return <div className="shrink-0 mx-2 mt-1 px-2 py-1 rounded bg-primary/10 text-[11px] text-fg">{t(a === null ? "review.measure.first" : "review.measure.second")}</div>;
  const [t0, t1] = [Math.min(a, b), Math.max(a, b)];
  const th = "font-normal text-dim text-end px-2 whitespace-nowrap";
  const td = "num text-end px-2";
  return (
    <div className="shrink-0 mx-2 mt-1 max-h-[38%] overflow-auto rounded border border-line text-[11px]" data-measure-table>
      <table className="w-full leading-[18px]">
        <thead>
          <tr className="border-b border-line">
            <th />
            <th className={th}>
              <b className="text-primary">A</b> <span className="num">{fmtLogTime(t0, true)}</span>
            </th>
            <th className={th}>
              <b className="text-primary">B</b> <span className="num">{fmtLogTime(t1, true)}</span>
            </th>
            <th className={th}>
              Δ <span className="num">{fmtDelta(t1 - t0)}</span>
            </th>
            <th className={th}>{t("review.measure.min")}</th>
            <th className={th}>{t("review.measure.mean")}</th>
            <th className={th}>{t("review.measure.max")}</th>
          </tr>
        </thead>
        <tbody>
          {plotted.map((p, i) => {
            const m = measured[i];
            return (
              <tr key={sid(p)}>
                <td className="px-2 text-muted whitespace-nowrap max-w-[40ch] truncate">
                  <i className="inline-block w-2.5 h-[3px] rounded-full align-middle me-1.5" style={{ background: p.color }} />
                  {plotName(p)}
                </td>
                <td className={td}>{fmtVal(m?.a)}</td>
                <td className={td}>{fmtVal(m?.b)}</td>
                <td className={`${td} text-fg font-medium`}>{fmtVal(deltaOf(m, turns.get(sid(p))))}</td>
                <td className={td}>{fmtVal(m?.min)}</td>
                <td className={td}>{fmtVal(m?.mean)}</td>
                <td className={td}>{fmtVal(m?.max)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
