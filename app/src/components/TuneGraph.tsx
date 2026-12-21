// The live tuning graph: target against actual rates and attitude, PID terms
// from PID_TUNING, vibration, or any field the vehicle sends. The core
// captures every sample as it arrives; this drains it ~30 times a second into
// ring buffers and paints a canvas on animation frames. No React state
// changes per sample, so a graph at 100 Hz costs no re-renders.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pause, Play, Plus, Trash2, X } from "lucide-react";
import { watchCanvasSize } from "../lib/canvasSize";
import { core, inTauri } from "../lib/core";
import { run } from "../lib/actions";
import { useApp } from "../lib/store";
import { mavCatalog, type MsgFields } from "../lib/mavFields";
import { namedValueName } from "../lib/status";
import {
  envelope,
  feed,
  gapLimit,
  MAX_SERIES,
  pidMaskBit,
  presetsFor,
  Ring,
  RING_CAP,
  scopeDrain,
  scopeWatch,
  trackingRms,
  useScopePrefs,
  type Series,
} from "../lib/scope";

const PALETTE = [
  "--primary",
  "#38bdf8",
  "#a3e635",
  "#c084fc",
  "#f472b6",
  "#facc15",
  "#2dd4bf",
  "#94a3b8",
];
const SPANS = [2, 5, 10, 30, 60];
const RATES = [10, 25, 50];
const MONO =
  '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
/** Drawn a little behind the newest sample so batches scroll in smoothly. */
const LAG_S = 0.12;

/** Colour slots: a target shares its colour with the line that follows it. */
export function colourSlots(series: Series[]): number[] {
  const out: number[] = [];
  let next = 0;
  series.forEach((s, i) => {
    if (s.target && i + 1 < series.length && !series[i + 1].target)
      out.push(next);
    else out.push(next++);
  });
  return out;
}

function niceStep(span: number, n: number) {
  const raw = span / Math.max(1, n);
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}
const decimals = (step: number) =>
  (String(+step.toPrecision(3)).split(".")[1] ?? "").length;
/** A measured rate: one decimal under 10 Hz, whole numbers above. */
const fmtHz = (hz: number) => `${hz < 10 ? hz.toFixed(1) : hz.toFixed(0)} Hz`;

const fmtV = (v: number | undefined) =>
  v === undefined || !isFinite(v)
    ? "–"
    : Math.abs(v) >= 100
      ? v.toFixed(0)
      : Math.abs(v) >= 10
        ? v.toFixed(1)
        : v.toFixed(Math.abs(v) >= 1 ? 2 : 3);

/** A short name for a field picked by hand: `PID_TUNING#1.P` → `PID roll · P`. */
function customLabel(
  key: string,
  t: (k: string, o: { defaultValue: string }) => string,
) {
  const dot = key.lastIndexOf(".");
  const msg = key.slice(0, dot);
  const field = key.slice(dot + 1);
  const named = namedValueName(msg);
  if (named !== undefined) return named;
  const m = /^PID_TUNING#(\d+)$/.exec(msg);
  if (m)
    return `${t(`tuning.graph.axis.${m[1]}`, { defaultValue: `PID ${m[1]}` })} · ${field}`;
  return `${msg} · ${field}`;
}

export function TuneGraph({
  height = 300,
  compact = false,
}: {
  height?: number;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const cls = useApp((s) => s.t?.class);
  const sysid = useApp((s) => s.t?.sysid);
  const prefs = useScopePrefs();
  const presets = useMemo(() => presetsFor(fw, cls), [fw, cls]);
  const preset = presets.find((p) => p.id === prefs.preset) ?? presets[0];
  const series: Series[] = useMemo(() => {
    const base = preset?.series ?? [];
    const extra = prefs.custom
      .filter((k) => !base.some((s) => s.key === k))
      .map((key): Series => ({ key }));
    return [...base, ...extra].slice(0, MAX_SERIES);
  }, [preset, prefs.custom]);
  const keys = series.map((s) => s.key).join("|");
  const slots = useMemo(() => colourSlots(series), [series]);
  const [paused, setPaused] = useState(false);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [picker, setPicker] = useState(false);

  const canvas = useRef<HTMLCanvasElement>(null);
  const rings = useRef<Ring[]>([]);
  const offset = useRef<number | null>(null);
  const viewEnd = useRef(0);
  const span = useRef(prefs.span);
  const hover = useRef<number | null>(null);
  const valueEls = useRef<(HTMLSpanElement | null)[]>([]);
  const rmsEl = useRef<HTMLSpanElement>(null);
  const rateEls = useRef<(HTMLSpanElement | null)[]>([]);
  const slowEl = useRef<HTMLDivElement>(null);
  const live = useRef({ paused, hidden, series, slots, hz: prefs.hz });
  live.current = { paused, hidden, series, slots, hz: prefs.hz };
  span.current = prefs.span;

  // Watch the keys in the core; a new set starts empty buffers.
  useEffect(() => {
    rings.current = series.map(() => new Ring(RING_CAP));
    offset.current = null;
    void scopeWatch(
      series.map((s) => s.key),
      prefs.hz,
    );
    return () => void scopeWatch([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys, prefs.hz, sysid]);

  // Drain loop.
  useEffect(() => {
    let stop = false;
    let timer = 0;
    const fake = !inTauri && import.meta.env.DEV ? fakeSource() : null;
    const tick = async () => {
      if (stop) return;
      try {
        const d = fake ? fake(live.current.series) : await scopeDrain();
        const rs = rings.current;
        if (!stop && d.series.length === rs.length) {
          const ss = live.current.series;
          d.series.forEach((flat, i) => feed(rs[i], flat, ss[i]?.scale ?? 1));
          const est = d.now - performance.now() / 1000;
          offset.current =
            offset.current === null || Math.abs(est - offset.current) > 1
              ? est
              : offset.current + (est - offset.current) * 0.05;
        }
      } catch {
        /* link gone: keep what we have */
      }
      timer = window.setTimeout(tick, 33);
    };
    void tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [keys]);

  // Backing store size.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const stopSize = watchCanvasSize(c, () => {
      const dpr = window.devicePixelRatio || 1;
      c.width = Math.round(c.clientWidth * dpr);
      c.height = Math.round(c.clientHeight * dpr);
    });
    return stopSize;
  }, []);

  // Paint loop.
  useEffect(() => {
    let id = 0;
    let colours: string[] = [];
    let theme = { line: "#444", dim: "#888", fg: "#eee", raised: "#222" };
    let themeAt = -1e9;
    let lastText = 0;
    let env = new Float32Array(0);
    const draw = (nowMs: number) => {
      id = requestAnimationFrame(draw);
      const c = canvas.current;
      const ctx = c?.getContext("2d");
      if (!c || !ctx || !c.clientWidth || !c.clientHeight) return;
      if (nowMs - themeAt > 2000) {
        themeAt = nowMs;
        const css = getComputedStyle(c);
        const v = (n: string) => css.getPropertyValue(n).trim();
        theme = {
          line: v("--line") || "#444",
          dim: v("--dim") || "#888",
          fg: v("--fg") || "#eee",
          raised: v("--raised") || "#222",
        };
        colours = PALETTE.map((p) =>
          p.startsWith("--") ? v(p) || "#f97316" : p,
        );
      }
      const {
        paused: isPaused,
        hidden: hid,
        series: ss,
        slots: sl,
      } = live.current;
      const rs = rings.current;
      if (!isPaused && offset.current !== null)
        viewEnd.current = nowMs / 1000 + offset.current - LAG_S;
      const sp = span.current;
      const t1 = viewEnd.current;
      const t0 = t1 - sp;
      const dpr = window.devicePixelRatio || 1;
      const W = c.clientWidth;
      const H = c.clientHeight;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      // Y range over what is visible.
      let lo = Infinity;
      let hi = -Infinity;
      const cols = Math.max(1, Math.floor(W));
      if (env.length < cols * 2) env = new Float32Array(cols * 2);
      ss.forEach((s, i) => {
        const r = rs[i];
        if (!r || hid.has(s.key)) return;
        for (let j = Math.max(0, r.lowerBound(t0) - 1); j < r.size; j++) {
          const k = r.at(j);
          if (r.t[k] > t1) break;
          const v = r.v[k];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      });
      if (!(hi >= lo)) {
        lo = -1;
        hi = 1;
      }
      if (hi - lo < 1e-6) {
        lo -= 0.5;
        hi += 0.5;
      }
      const padY = (hi - lo) * 0.08;
      lo -= padY;
      hi += padY;
      const fs = 9.5;
      const plotH = H - fs - 8;
      const step = niceStep(
        hi - lo,
        Math.max(2, Math.min(6, Math.floor(plotH / 34))),
      );
      lo = Math.floor(lo / step) * step;
      hi = Math.ceil(hi / step) * step;
      const dec = decimals(step);
      ctx.font = `${fs}px ${MONO}`;
      const ticks: number[] = [];
      for (let v = lo; v <= hi + step * 1e-6; v += step)
        ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
      const labels = ticks.map((v) => v.toFixed(dec));
      const X0 =
        Math.ceil(
          Math.max(...labels.map((l) => ctx.measureText(l).width), 10),
        ) + 8;
      const X1 = W - 4;
      const Y0 = 4;
      const Y1 = Y0 + plotH;
      const pw = X1 - X0;
      const yOf = (v: number) => Y1 - ((v - lo) / (hi - lo)) * plotH;
      const xOf = (tm: number) => X0 + ((tm - t0) / sp) * pw;

      ctx.lineWidth = 1;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ticks.forEach((v, i) => {
        const y = Math.round(yOf(v)) + 0.5;
        ctx.strokeStyle = theme.line;
        ctx.globalAlpha = v === 0 ? 0.9 : 0.45;
        ctx.beginPath();
        ctx.moveTo(X0, y);
        ctx.lineTo(X1, y);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.fillStyle = theme.dim;
        ctx.fillText(labels[i], X0 - 5, Math.max(Y0 + fs / 2, Math.min(Y1, y)));
      });
      // Time grid: seconds back from the right edge.
      const xs = niceStep(sp, Math.max(2, Math.floor(pw / 90)));
      ctx.textBaseline = "alphabetic";
      for (let s = 0; s <= sp + 1e-6; s += xs) {
        const x = Math.round(X1 - (s / sp) * pw) + 0.5;
        ctx.strokeStyle = theme.line;
        ctx.globalAlpha = 0.25;
        ctx.beginPath();
        ctx.moveTo(x, Y0);
        ctx.lineTo(x, Y1);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.fillStyle = theme.dim;
        ctx.textAlign = s === 0 ? "right" : "center";
        ctx.fillText(
          s === 0 ? (isPaused ? "" : "0") : `-${+s.toFixed(2)}s`,
          x,
          H - 2,
        );
      }

      // Traces.
      ctx.save();
      ctx.beginPath();
      ctx.rect(X0, Y0 - 1, pw, plotH + 2);
      ctx.clip();
      ctx.lineJoin = "round";
      ss.forEach((s, i) => {
        const r = rs[i];
        if (!r || hid.has(s.key) || !r.size) return;
        const col = colours[sl[i] % colours.length] ?? "#f97316";
        ctx.strokeStyle = col;
        ctx.fillStyle = col;
        ctx.lineWidth = s.target ? 1.25 : 1.6;
        ctx.setLineDash(s.target ? [5, 3] : []);
        const first = Math.max(0, r.lowerBound(t0) - 1);
        let count = 0;
        for (let j = first; j < r.size && r.t[r.at(j)] <= t1; j++) count++;
        if (count > pw * 2) {
          // Dense: one min-max stroke per pixel column.
          envelope(r, t0, t1, cols, env);
          ctx.beginPath();
          let started = false;
          for (let cx = 0; cx < cols; cx++) {
            const a = env[cx * 2];
            const b = env[cx * 2 + 1];
            if (!(a <= b)) continue;
            const x = X0 + ((cx + 0.5) / cols) * pw;
            if (!started) {
              ctx.moveTo(x, yOf(a));
              started = true;
            } else ctx.lineTo(x, yOf(a));
            ctx.lineTo(x, yOf(b));
          }
          ctx.stroke();
        } else {
          ctx.beginPath();
          let prevT = -Infinity;
          const gap = gapLimit(r.interval());
          for (let j = first; j < r.size; j++) {
            const k = r.at(j);
            const tm = r.t[k];
            if (tm > t1 + gap) break;
            // A gap of a few of the stream's own intervals breaks the line.
            if (tm - prevT > gap) ctx.moveTo(xOf(tm), yOf(r.v[k]));
            else ctx.lineTo(xOf(tm), yOf(r.v[k]));
            prevT = tm;
          }
          ctx.stroke();
        }
      });
      ctx.setLineDash([]);

      // Hover: a cursor line and every value at that time.
      const hx = hover.current;
      if (hx !== null && hx >= X0 && hx <= X1) {
        const tm = t0 + ((hx - X0) / pw) * sp;
        ctx.strokeStyle = theme.dim;
        ctx.globalAlpha = 0.7;
        ctx.beginPath();
        ctx.moveTo(Math.round(hx) + 0.5, Y0);
        ctx.lineTo(Math.round(hx) + 0.5, Y1);
        ctx.stroke();
        ctx.globalAlpha = 1;
        const rows: [string, string][] = [];
        ss.forEach((s, i) => {
          if (hid.has(s.key)) return;
          const v = rs[i]?.nearest(tm, Math.max(0.05, sp / pw) * 4);
          if (v === undefined) return;
          const col = colours[sl[i] % colours.length];
          ctx.fillStyle = col;
          ctx.beginPath();
          ctx.arc(hx, yOf(v), 2.5, 0, Math.PI * 2);
          ctx.fill();
          rows.push([col, fmtV(v)]);
        });
        if (rows.length) {
          ctx.font = `${fs + 0.5}px ${MONO}`;
          const head = `${(tm - t1).toFixed(2)}s`;
          const w =
            Math.max(
              ctx.measureText(head).width,
              ...rows.map((r) => ctx.measureText(r[1]).width + 12),
            ) + 12;
          const h = (rows.length + 1) * (fs + 4) + 6;
          const bx = hx + 10 + w > X1 ? hx - 10 - w : hx + 10;
          ctx.fillStyle = theme.raised;
          ctx.globalAlpha = 0.95;
          ctx.fillRect(bx, Y0 + 2, w, h);
          ctx.globalAlpha = 1;
          ctx.strokeStyle = theme.line;
          ctx.strokeRect(bx + 0.5, Y0 + 2.5, w - 1, h - 1);
          ctx.textAlign = "left";
          ctx.textBaseline = "top";
          ctx.fillStyle = theme.dim;
          ctx.fillText(head, bx + 6, Y0 + 6);
          rows.forEach(([col, txt], i) => {
            const y = Y0 + 6 + (i + 1) * (fs + 4);
            ctx.fillStyle = col;
            ctx.fillRect(bx + 6, y + 3, 7, 3);
            ctx.fillStyle = theme.fg;
            ctx.fillText(txt, bx + 18, y);
          });
        }
      }
      ctx.restore();

      // Legend values and tracking error, ten times a second.
      if (nowMs - lastText > 100) {
        lastText = nowMs;
        ss.forEach((_, i) => {
          const el = valueEls.current[i];
          if (el)
            el.textContent = fmtV(
              isPaused ? rs[i]?.nearest(t1, sp) : rs[i]?.last(),
            );
          const re = rateEls.current[i];
          const dt = rs[i]?.interval();
          if (re) re.textContent = dt ? fmtHz(1 / dt) : "";
        });
        // Say so when the vehicle sends something much slower than asked.
        if (slowEl.current) {
          const want = live.current.hz;
          let slow: { msg: string; hz: number } | undefined;
          ss.forEach((s, i) => {
            const r = rs[i];
            const dt = r?.interval(8);
            if (!r || !dt || r.size < 4 || slow) return;
            const msg = s.key.split(/[#.]/)[0];
            // HEARTBEAT is never asked to go faster.
            if (msg !== "HEARTBEAT" && 1 / dt < want / 2)
              slow = { msg, hz: 1 / dt };
          });
          slowEl.current.textContent = slow
            ? t("tuning.graph.slow", {
                msg: slow.msg,
                hz: fmtHz(slow.hz),
                want: `${want} Hz`,
              })
            : "";
          slowEl.current.hidden = !slow;
        }
        if (rmsEl.current) {
          const pair = ss.length >= 2 && ss[0].target && !ss[1].target;
          const e =
            pair && rs[0] && rs[1]
              ? trackingRms(rs[0], rs[1], t0, t1)
              : undefined;
          rmsEl.current.textContent =
            e === undefined
              ? ""
              : t("tuning.graph.rms", {
                  value: fmtV(e),
                  unit: ss[1].unit ?? "",
                });
        }
      }
    };
    id = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(id);
  }, [t]);

  // Mouse: wheel zooms time, drag pans (and pauses), double-click goes live.
  const drag = useRef<{ x: number; end: number } | null>(null);
  const onWheel = (e: React.WheelEvent) => {
    const k = e.deltaY > 0 ? 1.25 : 0.8;
    const next = Math.min(120, Math.max(0.5, +(span.current * k).toFixed(2)));
    if (paused) {
      // Keep the time under the cursor where it is.
      const rect = e.currentTarget.getBoundingClientRect();
      const f = (e.clientX - rect.left) / rect.width;
      const tm = viewEnd.current - span.current * (1 - f);
      viewEnd.current = tm + next * (1 - f);
    }
    prefs.set({ span: next });
  };
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, end: viewEnd.current };
  };
  const onMove = (e: React.PointerEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    hover.current = e.clientX - rect.left;
    const d = drag.current;
    if (d && Math.abs(e.clientX - d.x) > 3) {
      if (!paused) setPaused(true);
      viewEnd.current = d.end - ((e.clientX - d.x) / rect.width) * span.current;
    }
  };
  const onUp = () => {
    drag.current = null;
  };

  const clear = () => rings.current.forEach((r) => r.clear());
  const toggle = (key: string) =>
    setHidden((h) => {
      const n = new Set(h);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  // PID_TUNING only comes for the axes switched on in GCS_PID_MASK.
  const mask = useApp((s) => s.params.GCS_PID_MASK?.value);
  const bit =
    preset?.axis && fw === "ardupilot" ? pidMaskBit(preset.axis, cls) : -1;
  const maskOff =
    bit >= 0 && mask !== undefined && (Math.round(mask) & (1 << bit)) === 0;

  return (
    <div
      className="flex flex-col gap-1.5 min-w-0"
      onKeyDown={(e) =>
        e.key === " " &&
        e.target === canvas.current &&
        (e.preventDefault(), setPaused((p) => !p))
      }
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <select
          className="input h-6 pe-6 text-[12px]"
          value={preset?.id ?? ""}
          onChange={(e) => prefs.set({ preset: e.target.value })}
          aria-label={t("tuning.graph.preset")}
        >
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {t(`tuning.graph.presets.${p.id}`)}
            </option>
          ))}
        </select>
        <div className="relative">
          <button
            className="btn h-6 px-2 flex items-center gap-1 text-[12px]"
            onClick={() => setPicker((v) => !v)}
            disabled={series.length >= MAX_SERIES}
            title={t("tuning.graph.addHelp")}
          >
            <Plus size={12} aria-hidden /> {t("tuning.graph.add")}
          </button>
          {picker && (
            <FieldPickerPopover
              onPick={(k) => {
                prefs.set({
                  custom: [...prefs.custom.filter((x) => x !== k), k],
                });
                setPicker(false);
              }}
              onClose={() => setPicker(false)}
            />
          )}
        </div>
        <button
          className={`btn h-6 px-2 flex items-center gap-1 text-[12px] ${paused ? "btn-primary" : ""}`}
          onClick={() => setPaused((p) => !p)}
          title={t("tuning.graph.pauseHelp")}
        >
          {paused ? (
            <Play size={12} aria-hidden />
          ) : (
            <Pause size={12} aria-hidden />
          )}
          {paused ? t("tuning.graph.resume") : t("tuning.graph.pause")}
        </button>
        <div className="seg" role="group" aria-label={t("tuning.graph.span")}>
          {SPANS.map((s) => (
            <button
              key={s}
              data-on={Math.abs(prefs.span - s) < 1e-6}
              onClick={() => prefs.set({ span: s })}
            >
              {s}s
            </button>
          ))}
        </div>
        {!compact && (
          <label
            className="flex items-center gap-1 text-[11px] text-dim"
            title={t("tuning.graph.rateHelp")}
          >
            {t("tuning.graph.rate")}
            <select
              className="input h-6 pe-6 text-[12px]"
              value={prefs.hz}
              onChange={(e) => prefs.set({ hz: Number(e.target.value) })}
            >
              {RATES.map((r) => (
                <option key={r} value={r}>
                  {r} Hz
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          className="btn h-6 w-6 p-0 grid place-items-center ms-auto"
          onClick={clear}
          title={t("tuning.graph.clear")}
          aria-label={t("tuning.graph.clear")}
        >
          <Trash2 size={12} aria-hidden />
        </button>
      </div>
      {maskOff && (
        <div className="flex items-center gap-2 rounded border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11.5px]">
          <span>
            {t("tuning.graph.maskOff", {
              axis: t(`tuning.graph.axisName.${preset!.axis}`),
            })}
          </span>
          <button
            className="btn h-6 ms-auto"
            onClick={() =>
              void run(
                core.setParam("GCS_PID_MASK", Math.round(mask!) | (1 << bit)),
              )
            }
          >
            {t("tuning.graph.maskOn")}
          </button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
        {series.map((s, i) => {
          const custom = !s.label;
          const off = hidden.has(s.key);
          return (
            <span
              key={s.key}
              className={`flex items-center gap-1.5 ${off ? "opacity-40" : ""}`}
            >
              <button
                className="flex items-center gap-1.5 hover:text-fg text-muted"
                onClick={() => toggle(s.key)}
                title={s.key}
              >
                <Swatch
                  colour={PALETTE[slots[i] % PALETTE.length]}
                  dashed={!!s.target}
                />
                <span>
                  {custom
                    ? customLabel(s.key, t)
                    : t(`tuning.graph.s.${s.label}`)}
                </span>
              </button>
              <span
                ref={(el) => {
                  valueEls.current[i] = el;
                }}
                className="num text-fg min-w-[3.5em]"
              />
              {s.unit && <span className="text-dim -ms-1">{s.unit}</span>}
              <span
                ref={(el) => {
                  rateEls.current[i] = el;
                }}
                className="num text-dim text-[10px]"
                title={t("tuning.graph.seenHelp")}
              />
              {custom && (
                <button
                  className="text-dim hover:text-fg"
                  onClick={() =>
                    prefs.set({
                      custom: prefs.custom.filter((k) => k !== s.key),
                    })
                  }
                  aria-label={t("tuning.graph.remove")}
                >
                  <X size={11} aria-hidden />
                </button>
              )}
            </span>
          );
        })}
        <span
          ref={rmsEl}
          className="ms-auto text-dim num"
          title={t("tuning.graph.rmsHelp")}
        />
      </div>
      <div
        ref={slowEl}
        hidden
        className="rounded border border-line bg-raised px-2.5 py-1 text-[11px] text-muted"
      />
      <canvas
        ref={canvas}
        tabIndex={0}
        aria-label={t("tuning.graph.title")}
        style={{ height }}
        className="w-full rounded border border-line bg-bg cursor-crosshair outline-none focus-visible:border-primary touch-none"
        onWheel={onWheel}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerLeave={() => {
          hover.current = null;
        }}
        onDoubleClick={() => {
          setPaused(false);
        }}
      />
      {!compact && (
        <div className="text-[10.5px] text-dim">{t("tuning.graph.hint")}</div>
      )}
    </div>
  );
}

function Swatch({ colour, dashed }: { colour: string; dashed: boolean }) {
  const c = colour.startsWith("--") ? `var(${colour})` : colour;
  return (
    <span
      aria-hidden
      className="inline-block w-3.5 h-0 border-t-2"
      style={{ borderColor: c, borderTopStyle: dashed ? "dashed" : "solid" }}
    />
  );
}

/** Any numeric field the vehicle sends, with a filter. */
function FieldPickerPopover({
  onPick,
  onClose,
}: {
  onPick: (key: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [cat, setCat] = useState<MsgFields[] | null>(null);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void mavCatalog().then(setCat);
    const away = (e: MouseEvent) =>
      !box.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", esc);
    };
  }, [onClose]);
  const needle = q.trim().toUpperCase();
  const rows: string[] = [];
  for (const m of cat ?? [])
    for (const [f] of m.fields)
      if (!needle || `${m.name}.${f}`.toUpperCase().includes(needle))
        rows.push(`${m.name}.${f}`);
  return (
    <div
      ref={box}
      className="absolute z-50 start-0 top-7 w-[320px] panel bg-panel shadow-2xl p-1.5"
    >
      <input
        autoFocus
        className="input h-6 w-full text-[12px]"
        placeholder={t("tuning.graph.search")}
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="max-h-[260px] overflow-y-auto mt-1">
        {cat === null ? (
          <div className="p-2 text-[11px] text-dim">
            {t("tuning.graph.loading")}
          </div>
        ) : rows.length === 0 ? (
          <div className="p-2 text-[11px] text-dim">
            {t("tuning.graph.none")}
          </div>
        ) : (
          rows.slice(0, 300).map((k) => (
            <button
              key={k}
              className="block w-full text-start px-2 py-0.5 rounded font-mono text-[11px] text-muted hover:bg-raised hover:text-fg"
              onClick={() => onPick(k)}
            >
              {k}
            </button>
          ))
        )}
      </div>
    </div>
  );
}

/** Without the core (UI preview in a browser): a simulated controller, so the graph can be seen. */
function fakeSource() {
  let last = performance.now() / 1000;
  const t0 = last;
  return (series: Series[]) => {
    const now = performance.now() / 1000;
    const out = series.map(() => [] as number[]);
    for (let tm = last; tm < now; tm += 0.02) {
      const x = tm - t0;
      const want = 40 * Math.sin(x * 1.3) + 15 * Math.sign(Math.sin(x * 0.45));
      const got =
        40 * Math.sin((x - 0.06) * 1.3) * 0.96 +
        15 *
          Math.sign(Math.sin((x - 0.08) * 0.45)) *
          (1 - Math.exp(-((x % 7) * 6))) +
        Math.sin(x * 37) * 1.2;
      series.forEach((s, i) => {
        const f = s.key.slice(s.key.lastIndexOf(".") + 1);
        const raw =
          s.target || f === "desired"
            ? want
            : f === "P"
              ? (want - got) * 0.4
              : f === "I"
                ? Math.sin(x * 0.2) * 3
                : f === "D"
                  ? Math.cos(x * 9) * 1.5
                  : f === "FF"
                    ? want * 0.1
                    : got;
        out[i].push(x, raw / (s.scale ?? 1));
      });
    }
    last = now;
    return { now: now - t0, series: out };
  };
}
