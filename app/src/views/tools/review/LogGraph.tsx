// The log graph: a canvas plot of the chosen fields on up to two value axes,
// with wheel zoom, drag to pan, shift-drag to zoom to a box and double-click
// for the whole log. The hover cursor is shared with the map and timeline.
// Data comes decimated for the visible range, so a 100 MB log draws as fast
// as a small one.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import {
  api,
  fmtLogTime,
  niceTicks,
  panView,
  rangeOf,
  timeTicks,
  useReview,
  valueAt,
  zoomView,
  type Plotted,
  type Series,
} from "../../../lib/review";
import { modeColor } from "./Timeline";
import { isCompassLogField, logWrapCrossing } from "../../../lib/angles";

const M = { top: 10, bottom: 20, left: 52, rightAxis: 52, right: 12 };

function sid(p: { key: string; field: string }) {
  return `${p.key}|${p.field}`;
}

function cssVar(el: Element, name: string, fallback: string) {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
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
  const [box, setBox] = useState<[number, number] | null>(null);
  const duration = info?.duration_s ?? 1;
  const hasRight = plotted.some((p) => p.axis === "right");
  const plotW = Math.max(10, size.w - M.left - (hasRight ? M.rightAxis : M.right));
  const plotH = Math.max(10, size.h - M.top - M.bottom);
  const tx = (tt: number) => M.left + ((tt - view[0]) / (view[1] - view[0] || 1)) * plotW;
  const xt = (x: number) => view[0] + ((x - M.left) / plotW) * (view[1] - view[0]);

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
        list.forEach((p, i) => {
          const s = res[i];
          if (s) data.current.set(sid(p), s);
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
    const axes: { axis: "left" | "right"; list: Plotted[]; range: [number, number] | null }[] = (["left", "right"] as const).map((axis) => ({
      axis,
      list: series(axis),
      range: rangeOf(
        series(axis).map((p) => data.current.get(sid(p))),
        view[0],
        view[1],
      ),
    }));
    for (const a of axes) {
      if (!a.range || !a.list.length) continue;
      const [lo, hi] = a.range;
      const ty = (v: number) => M.top + plotH - ((v - lo) / (hi - lo)) * plotH;
      g.textAlign = a.axis === "left" ? "right" : "left";
      g.textBaseline = "middle";
      const ticks = niceTicks(lo, hi, Math.max(2, Math.floor(plotH / 40)));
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
        g.fillText(fmtVal(v), a.axis === "left" ? M.left - 6 : M.left + plotW + 6, y);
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
        const compass = isCompassLogField(p.field);
        let pen = false;
        for (let i = 0; i < s.t.length; i++) {
          const v = s.v[i];
          if (!isFinite(v)) {
            pen = false;
            continue;
          }
          const x = tx(s.t[i]);
          const y = ty(v);
          const cross = compass && pen ? logWrapCrossing(s.v[i - 1], v) : null;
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
    if (box) {
      const [a, b] = box;
      g.fillStyle = cssVar(c, "--primary", "#f97316");
      g.globalAlpha = 0.15;
      g.fillRect(Math.min(tx(a), tx(b)), M.top, Math.abs(tx(b) - tx(a)), plotH);
      g.globalAlpha = 1;
    }
  });

  // Mouse: wheel zoom, drag pan, shift-drag box zoom, double-click all.
  const drag = useRef<{ x: number; view: [number, number]; box: boolean; moved: boolean } | null>(null);
  useEffect(() => {
    const c = canvas.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const st = useReview.getState();
      const rect = c.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const span = st.view[1] - st.view[0];
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const d = (e.shiftKey ? e.deltaY : e.deltaX) || e.deltaY;
        st.set({ view: panView(st.view, (d / plotW) * span, duration) });
        return;
      }
      const at = st.view[0] + ((x - M.left) / plotW) * span;
      st.set({ view: zoomView(st.view, at, Math.pow(1.0015, e.deltaY), duration) });
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, [plotW, duration]);

  const onDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    drag.current = { x: e.nativeEvent.offsetX, view: view, box: e.shiftKey, moved: false };
  };
  const onMove = (e: React.MouseEvent) => {
    const x = e.nativeEvent.offsetX;
    const d = drag.current;
    if (d) {
      if (Math.abs(x - d.x) > 2) d.moved = true;
      if (d.box) {
        setBox([xt(d.x), xt(x)]);
      } else if (d.moved) {
        const dt = ((d.x - x) / plotW) * (d.view[1] - d.view[0]);
        set({ view: panView(d.view, dt, duration) });
      }
    }
    if (x >= M.left && x <= M.left + plotW) set({ cursor: xt(x) });
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.box && box) {
      const [a, b] = box[0] < box[1] ? box : [box[1], box[0]];
      if (b - a > 0.05) set({ view: [Math.max(0, a), Math.min(duration, b)] });
    }
    setBox(null);
  };

  const remove = (p: Plotted) => set({ plotted: plotted.filter((x) => x !== p) });
  const flip = (p: Plotted) => set({ plotted: plotted.map((x) => (x === p ? { ...x, axis: x.axis === "left" ? "right" : "left" } : x)) });
  const units = new Map(info?.messages.flatMap((m) => m.fields.map((f) => [`${m.key}|${f.name}`, f.unit])) ?? []);
  void rev;

  return (
    <div ref={wrap} className="relative flex-1 min-h-0 select-none">
      <canvas
        ref={canvas}
        className={`absolute inset-0 w-full h-full ${drag.current?.moved ? "cursor-grabbing" : "cursor-crosshair"}`}
        onMouseDown={onDown}
        onMouseMove={onMove}
        onMouseUp={onUp}
        onMouseLeave={onUp}
        onDoubleClick={() => set({ view: [0, duration] })}
      />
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
