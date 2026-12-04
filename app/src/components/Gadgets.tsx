// Gadgets: opt-in gauges and readouts the user places on the Fly view.
// Values are drawn from `live.t` in an animation-frame loop that writes to the
// DOM directly, so telemetry never re-renders React.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ExternalLink, Gauge, GripHorizontal, Plus, Settings2, X } from "lucide-react";
import { FIELDS, field, level, type Field, type Level } from "../lib/fields";
import { live, useApp, type GadgetCfg, type GadgetKind } from "../lib/store";
import { BOARD, popOutGadget } from "../lib/gadgetBoard";
import { CockpitList } from "./Cockpits";

const COLORS: Record<Level, string> = { ok: "var(--fg)", warn: "var(--warn)", crit: "var(--bad)" };
const SIZES: Record<GadgetKind, [number, number]> = { dial: [190, 190], readout: [150, 76], bar: [220, 64], spark: [240, 96] };

export const PRESETS: { kind: GadgetKind; field: string }[] = [
  { kind: "dial", field: "airspeed" },
  { kind: "dial", field: "groundspeed" },
  { kind: "readout", field: "alt_rel" },
  { kind: "spark", field: "climb" },
  { kind: "bar", field: "battery_remaining" },
  { kind: "readout", field: "battery_voltage" },
  { kind: "dial", field: "throttle" },
  { kind: "readout", field: "dist_to_home" },
];

/**
 * Add a gadget in the first free spot, scanning columns from the right edge
 * (below the add button) towards the left panel.
 */
export function addGadget(kind: GadgetKind, fieldKey: string) {
  const s = useApp.getState();
  const [w, h] = SIZES[kind];
  // Only gadgets on this surface (Fly view or the board window) take up room.
  const list = s.settings.gadgets.filter((g) => g.board === BOARD);
  const view = document.querySelector(BOARD ? "[data-gadget-board]" : "[data-fly-view]") as HTMLElement | null;
  const W = view?.clientWidth ?? 1200;
  const H = (view?.clientHeight ?? 700) - (BOARD ? 0 : 140);
  const minX = BOARD ? 0 : 400;
  const gap = 10;
  const hits = (x: number, y: number) => list.some((o) => x < o.x + o.w + gap && x + w + gap > o.x && y < o.y + o.h + gap && y + h + gap > o.y);
  let spot = { x: W - w - 12, y: 48 };
  search: for (let x = W - w - 12; x >= minX; x -= 20) {
    for (let y = 48; y + h <= H; y += 12) {
      if (!hits(x, y)) {
        spot = { x, y };
        break search;
      }
    }
  }
  const g: GadgetCfg = { id: `${Date.now().toString(36)}${list.length}`, kind, field: fieldKey, ...spot, w, h, board: BOARD };
  s.setSettings({ gadgets: [...s.settings.gadgets, g] });
}

function updateGadget(id: string, p: Partial<GadgetCfg>) {
  const s = useApp.getState();
  s.setSettings({ gadgets: s.settings.gadgets.map((g) => (g.id === id ? { ...g, ...p } : g)) });
}

function removeGadget(id: string) {
  const s = useApp.getState();
  s.setSettings({ gadgets: s.settings.gadgets.filter((g) => g.id !== id) });
}

/** Calls `draw` every frame with the field's current value (NaN without telemetry). */
function useLive(f: Field, draw: (v: number, dt: number) => void) {
  const ref = useRef(draw);
  ref.current = draw;
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const t = live.t;
      ref.current(t ? f.get(t) : NaN, dt);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [f]);
}

/** The gadgets on this surface: the Fly view, or the gadget board in its own window. */
export function GadgetLayer() {
  const all = useApp((s) => s.settings.gadgets);
  const gadgets = all.filter((g) => g.board === BOARD);
  return (
    <>
      {gadgets.map((g) => (
        <GadgetFrame key={g.id} g={g} />
      ))}
    </>
  );
}

function GadgetFrame({ g }: { g: GadgetCfg }) {
  const { t } = useTranslation();
  const f = field(g.field);
  const box = useRef<HTMLDivElement>(null);
  const [live2, setLive2] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [editing, setEditing] = useState(false);
  const r = live2 ?? g;

  // Drag (move) or resize with pointer capture; commit once on release.
  const start = (e: React.PointerEvent, mode: "move" | "size") => {
    e.preventDefault();
    e.stopPropagation();
    const parent = box.current!.offsetParent as HTMLElement;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const s0 = { x: g.x, y: g.y, w: g.w, h: g.h };
    let cur = s0;
    const square = g.kind === "dial";
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      const dy = ev.clientY - y0;
      if (mode === "move") {
        cur = {
          ...s0,
          x: Math.max(0, Math.min(parent.clientWidth - s0.w, s0.x + dx)),
          y: Math.max(0, Math.min(parent.clientHeight - s0.h, s0.y + dy)),
        };
      } else {
        const w = Math.max(90, s0.w + dx);
        const h = square ? w : Math.max(52, s0.h + dy);
        cur = { ...s0, w, h };
      }
      setLive2(cur);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setLive2(null);
      updateGadget(g.id, cur);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div ref={box} className="group absolute z-[610] select-none" style={{ left: r.x, top: r.y, width: r.w, height: r.h }}>
      <div className="absolute inset-0 rounded-xl bg-[color-mix(in_oklch,var(--panel),transparent_18%)] backdrop-blur-[6px] border border-line/70 shadow-[0_8px_24px_rgba(0,0,0,.35)] overflow-hidden">
        {g.kind === "dial" && <Dial g={g} f={f} />}
        {g.kind === "readout" && <Readout g={g} f={f} />}
        {g.kind === "bar" && <Bar g={g} f={f} />}
        {g.kind === "spark" && <Spark g={g} f={f} />}
      </div>
      {/* hover chrome: drag handle, settings, remove, resize */}
      <div
        className="absolute left-1/2 -translate-x-1/2 -top-2.5 h-5 px-2 rounded-full bg-raised border border-line text-dim flex items-center gap-1.5 opacity-0 group-hover:opacity-100 transition-opacity cursor-grab active:cursor-grabbing touch-none"
        onPointerDown={(e) => start(e, "move")}
        title={t("gadget.drag")}
      >
        <GripHorizontal size={12} />
        <button className="hover:text-fg" onPointerDown={(e) => e.stopPropagation()} onClick={() => setEditing(!editing)} title={t("gadget.settings")}>
          <Settings2 size={11} />
        </button>
        {!BOARD && (
          <button className="hover:text-fg" onPointerDown={(e) => e.stopPropagation()} onClick={() => void popOutGadget(g.id)} title={t("gadget.popOut")}>
            <ExternalLink size={11} />
          </button>
        )}
        <button className="hover:text-bad" onPointerDown={(e) => e.stopPropagation()} onClick={() => removeGadget(g.id)} title={t("gadget.remove")}>
          <X size={12} />
        </button>
      </div>
      <div
        className="absolute right-0 bottom-0 w-3.5 h-3.5 cursor-nwse-resize opacity-0 group-hover:opacity-100 touch-none"
        style={{ background: "linear-gradient(135deg, transparent 50%, var(--muted) 50%, var(--muted) 60%, transparent 60%, transparent 72%, var(--muted) 72%, var(--muted) 82%, transparent 82%)" }}
        onPointerDown={(e) => start(e, "size")}
      />
      {editing && <GadgetSettings g={g} anchor={box} onClose={() => setEditing(false)} />}
    </div>
  );
}

const range = (g: GadgetCfg, f: Field) => ({
  min: g.min ?? f.min,
  max: g.max ?? f.max,
  warn: g.warn ?? f.warn,
  crit: g.crit ?? f.crit,
});

const fmt = (v: number, f: Field) => (isFinite(v) ? v.toFixed(f.decimals) : "—");

// ---------------------------------------------------------------- dial

const A0 = 135; // degrees, clockwise from +x: start of the 270° arc
const SWEEP = 270;
const polar = (cx: number, cy: number, r: number, deg: number) => [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)];
function arc(r: number, a: number, b: number) {
  const [x0, y0] = polar(100, 100, r, a);
  const [x1, y1] = polar(100, 100, r, b);
  return `M${x0} ${y0} A${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${x1} ${y1}`;
}

function Dial({ g, f }: { g: GadgetCfg; f: Field }) {
  const { t } = useTranslation();
  const { min, max, warn, crit } = range(g, f);
  const needle = useRef<SVGGElement>(null);
  const value = useRef<SVGTextElement>(null);
  const prog = useRef<SVGPathElement>(null);
  const sm = useRef(min);
  const toDeg = (v: number) => A0 + (Math.max(min, Math.min(max, v)) - min) / (max - min || 1) * SWEEP;

  useLive(f, (v, dt) => {
    const target = isFinite(v) ? v : min;
    sm.current += (target - sm.current) * (1 - Math.exp(-dt * 14));
    const deg = toDeg(sm.current);
    needle.current?.setAttribute("transform", `rotate(${deg} 100 100)`);
    const lv = level(v, f.bad, warn, crit);
    if (value.current) {
      value.current.textContent = fmt(v, f);
      value.current.style.fill = COLORS[lv];
    }
    if (prog.current) {
      prog.current.setAttribute("d", arc(84, A0, Math.max(A0 + 0.01, deg)));
      prog.current.style.stroke = lv === "ok" ? "var(--primary)" : COLORS[lv];
    }
  });

  // Threshold bands along the outer edge.
  const bands: { a: number; b: number; c: string }[] = [];
  if (f.bad === "high") {
    if (warn !== undefined) bands.push({ a: toDeg(warn), b: toDeg(crit ?? max), c: "var(--warn)" });
    if (crit !== undefined) bands.push({ a: toDeg(crit), b: toDeg(max), c: "var(--bad)" });
  } else if (f.bad === "low") {
    if (warn !== undefined) bands.push({ a: toDeg(crit ?? min), b: toDeg(warn), c: "var(--warn)" });
    if (crit !== undefined) bands.push({ a: toDeg(min), b: toDeg(crit), c: "var(--bad)" });
  }
  const majors = 5;
  const ticks = Array.from({ length: majors * 5 + 1 }, (_, i) => i);
  return (
    <svg viewBox="0 0 200 200" className="w-full h-full">
      <path d={arc(84, A0, A0 + SWEEP)} fill="none" stroke="var(--line)" strokeWidth="10" strokeLinecap="round" />
      <path ref={prog} d={arc(84, A0, A0 + 0.01)} fill="none" stroke="var(--primary)" strokeWidth="10" strokeLinecap="round" opacity="0.9" />
      {bands.map((b, i) => (
        <path key={i} d={arc(94, b.a, b.b)} fill="none" stroke={b.c} strokeWidth="3" />
      ))}
      {ticks.map((i) => {
        const deg = A0 + (i / (majors * 5)) * SWEEP;
        const major = i % 5 === 0;
        const [x0, y0] = polar(100, 100, major ? 66 : 70, deg);
        const [x1, y1] = polar(100, 100, 75, deg);
        const [lx, ly] = polar(100, 100, 54, deg);
        const val = min + ((max - min) * i) / (majors * 5);
        return (
          <g key={i}>
            <line x1={x0} y1={y0} x2={x1} y2={y1} stroke={major ? "var(--muted)" : "var(--dim)"} strokeWidth={major ? 2 : 1} />
            {major && (
              <text x={lx} y={ly + 3.5} textAnchor="middle" fontSize="10" fill="var(--dim)" className="num">
                {+val.toFixed(Math.abs(max - min) < 10 ? 1 : 0)}
              </text>
            )}
          </g>
        );
      })}
      <g ref={needle} transform={`rotate(${A0} 100 100)`}>
        <path d="M100 96.5 L178 100 L100 103.5 Z" fill="var(--primary)" />
        <path d="M100 98 L74 100 L100 102 Z" fill="var(--muted)" />
      </g>
      <circle cx="100" cy="100" r="7" fill="var(--raised)" stroke="var(--primary)" strokeWidth="2.5" />
      <text ref={value} x="100" y="181" textAnchor="middle" fontSize="28" fontWeight="600" fill="var(--fg)" className="num">
        —
      </text>
      <text x="100" y="196" textAnchor="middle" fontSize="9.5" fill="var(--dim)" letterSpacing="0.06em">
        {`${t(`field.${f.key}`).toUpperCase()}${f.unit ? ` · ${f.unit}` : ""}`}
      </text>
    </svg>
  );
}

// ---------------------------------------------------------------- readout

function Readout({ g, f }: { g: GadgetCfg; f: Field }) {
  const { t } = useTranslation();
  const { warn, crit } = range(g, f);
  const value = useRef<HTMLSpanElement>(null);
  useLive(f, (v) => {
    if (!value.current) return;
    value.current.textContent = fmt(v, f);
    value.current.style.color = COLORS[level(v, f.bad, warn, crit)];
  });
  const size = Math.max(18, Math.min(g.h * 0.5, g.w * 0.26));
  return (
    <div className="h-full flex flex-col justify-center px-3">
      <span className="text-[10px] uppercase tracking-wider text-dim truncate">{t(`field.${f.key}`)}</span>
      <span className="flex items-baseline gap-1 leading-none">
        <span ref={value} className="num font-semibold" style={{ fontSize: size }}>
          —
        </span>
        <span className="text-muted text-xs">{f.unit}</span>
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- bar

function Bar({ g, f }: { g: GadgetCfg; f: Field }) {
  const { t } = useTranslation();
  const { min, max, warn, crit } = range(g, f);
  const fill = useRef<HTMLDivElement>(null);
  const value = useRef<HTMLSpanElement>(null);
  const sm = useRef(min);
  const pct = (v: number) => Math.max(0, Math.min(1, (v - min) / (max - min || 1))) * 100;
  useLive(f, (v, dt) => {
    sm.current += ((isFinite(v) ? v : min) - sm.current) * (1 - Math.exp(-dt * 10));
    const lv = level(v, f.bad, warn, crit);
    if (fill.current) {
      fill.current.style.width = `${pct(sm.current)}%`;
      fill.current.style.background = lv === "ok" ? "var(--primary)" : COLORS[lv];
    }
    if (value.current) value.current.textContent = `${fmt(v, f)} ${f.unit}`;
  });
  return (
    <div className="h-full flex flex-col justify-center gap-1.5 px-3">
      <div className="flex justify-between text-[10px] uppercase tracking-wider text-dim">
        <span className="truncate">{t(`field.${f.key}`)}</span>
        <span ref={value} className="num normal-case text-[12px] text-fg font-semibold">
          —
        </span>
      </div>
      <div className="relative h-2.5 rounded-full bg-line overflow-hidden">
        <div ref={fill} className="absolute inset-y-0 left-0 rounded-full" style={{ width: 0 }} />
        {[warn, crit].map((x, i) => x !== undefined && <div key={i} className="absolute inset-y-0 w-px bg-black/60" style={{ left: `${pct(x)}%` }} />)}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- sparkline

const SPARK_N = 300; // 30 s at 10 Hz

function Spark({ g, f }: { g: GadgetCfg; f: Field }) {
  const { t } = useTranslation();
  const { warn, crit } = range(g, f);
  const line = useRef<SVGPolylineElement>(null);
  const area = useRef<SVGPolygonElement>(null);
  const value = useRef<HTMLSpanElement>(null);
  const buf = useRef<number[]>([]);
  const acc = useRef(0);
  useLive(f, (v, dt) => {
    acc.current += dt;
    if (value.current) {
      value.current.textContent = `${fmt(v, f)} ${f.unit}`;
      value.current.style.color = COLORS[level(v, f.bad, warn, crit)];
    }
    if (acc.current < 0.1) return;
    acc.current = 0;
    const b = buf.current;
    b.push(isFinite(v) ? v : NaN);
    if (b.length > SPARK_N) b.shift();
    const vals = b.filter(isFinite);
    if (vals.length < 2 || !line.current) return;
    let lo = Math.min(...vals);
    let hi = Math.max(...vals);
    if (hi - lo < 1e-6) {
      hi += 1;
      lo -= 1;
    }
    const pts = b.map((x, i) => `${((i + SPARK_N - b.length) / (SPARK_N - 1)) * 100},${isFinite(x) ? 38 - ((x - lo) / (hi - lo)) * 34 : 38}`).join(" ");
    line.current.setAttribute("points", pts);
    area.current?.setAttribute("points", `${((SPARK_N - b.length) / (SPARK_N - 1)) * 100},40 ${pts} 100,40`);
  });
  return (
    <div className="h-full flex flex-col px-3 pt-2 pb-1.5">
      <div className="flex justify-between text-[10px] uppercase tracking-wider text-dim">
        <span className="truncate">{t(`field.${f.key}`)}</span>
        <span ref={value} className="num normal-case text-[12px] font-semibold">
          —
        </span>
      </div>
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="flex-1 w-full mt-1">
        <defs>
          <linearGradient id={`sg-${g.id}`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="var(--primary)" stopOpacity="0.35" />
            <stop offset="1" stopColor="var(--primary)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <polygon ref={area} points="" fill={`url(#sg-${g.id})`} />
        <polyline ref={line} points="" fill="none" stroke="var(--primary)" strokeWidth="1.6" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------- settings

/** Right edge reserved for the drawer tabs, so popovers never slide under them. */
const RIGHT_TABS_W = 26;

function GadgetSettings({ g, anchor, onClose }: { g: GadgetCfg; anchor: React.RefObject<HTMLDivElement | null>; onClose: () => void }) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  // Drawn in a portal above everything, placed under the gadget (or above it,
  // or to its left) so it stays fully on screen and clear of the drawer tabs.
  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      const p = panel.current;
      if (!a || !p) return;
      const w = p.offsetWidth;
      const h = p.offsetHeight;
      const maxX = window.innerWidth - RIGHT_TABS_W - w - 8;
      let x = Math.max(8, Math.min(a.left, maxX));
      let y = a.bottom + 6;
      if (y + h > window.innerHeight - 8) y = a.top - h - 6;
      if (y < 8) {
        // No room above or below: beside the gadget, left side first.
        y = Math.max(8, Math.min(a.top, window.innerHeight - h - 8));
        x = a.left - w - 6 >= 8 ? a.left - w - 6 : Math.min(a.right + 6, maxX);
      }
      setPos({ x, y });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor, g.x, g.y, g.w, g.h]);
  const f = field(g.field);
  const r = range(g, f);
  const num = (k: "min" | "max" | "warn" | "crit") => (
    <label className="flex items-center justify-between gap-2">
      <span className="text-dim">{t(`gadget.${k}`)}</span>
      <input
        className="input h-6 w-20 num text-right text-xs"
        type="number"
        defaultValue={r[k] ?? ""}
        onBlur={(e) => updateGadget(g.id, { [k]: e.target.value === "" ? undefined : Number(e.target.value) })}
      />
    </label>
  );
  return createPortal(
    <div
      ref={panel}
      className="fixed z-[2200] w-[220px] panel p-2.5 grid gap-1.5 text-xs shadow-[0_12px_32px_rgba(0,0,0,.5)]"
      style={{ left: pos?.x ?? 0, top: pos?.y ?? 0, visibility: pos ? "visible" : "hidden" }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <label className="flex items-center justify-between gap-2">
        <span className="text-dim">{t("gadget.value")}</span>
        <select className="input h-6 text-xs w-32" value={g.field} onChange={(e) => updateGadget(g.id, { field: e.target.value, min: undefined, max: undefined, warn: undefined, crit: undefined })}>
          {FIELDS.map((x) => (
            <option key={x.key} value={x.key}>
              {t(`field.${x.key}`)}
            </option>
          ))}
        </select>
      </label>
      <div className="seg w-full">
        {(["dial", "readout", "bar", "spark"] as GadgetKind[]).map((k) => (
          <button
            key={k}
            className="flex-1"
            data-on={g.kind === k}
            onClick={() => updateGadget(g.id, { kind: k, w: SIZES[k][0], h: SIZES[k][1] })}
          >
            {t(`gadget.kind.${k}`)}
          </button>
        ))}
      </div>
      {num("min")}
      {num("max")}
      {f.bad !== "none" && num("warn")}
      {f.bad !== "none" && num("crit")}
      <button className="btn h-6 mt-1" onClick={onClose}>
        {t("common.close")}
      </button>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- add menu

export function AddGadgetButton() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState({ kind: "dial" as GadgetKind, field: "airspeed" });
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);
  return (
    <div ref={ref} className="absolute right-2.5 top-2.5 z-[640]">
      <button className="btn h-7 px-2 shadow-[0_4px_14px_rgba(0,0,0,.35)]" onClick={() => setOpen(!open)} title={t("gadget.addTitle")}>
        <Gauge size={14} /> <Plus size={12} className="-ml-1" />
        {t("gadget.add")}
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1.5 w-[250px] panel py-1 text-[12.5px]">
          <div className="px-3 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadget.suggested")}</div>
          {PRESETS.map((p) => (
            <button
              key={`${p.kind}-${p.field}`}
              className="w-full flex items-center gap-2 px-3 h-7 text-left hover:bg-raised"
              onClick={() => {
                addGadget(p.kind, p.field);
                setOpen(false);
              }}
            >
              {t(`field.${p.field}`)}
              <span className="ml-auto text-[10.5px] text-dim">{t(`gadget.kind.${p.kind}`)}</span>
            </button>
          ))}
          <div className="my-1 h-px bg-line" />
          <CockpitList onDone={() => setOpen(false)} />
          <div className="my-1 h-px bg-line" />
          <div className="px-3 pt-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadget.custom")}</div>
          <div className="px-3 pb-2 grid gap-1.5">
            <select className="input h-6 text-xs" value={custom.field} onChange={(e) => setCustom({ ...custom, field: e.target.value })}>
              {FIELDS.map((x) => (
                <option key={x.key} value={x.key}>
                  {t(`field.${x.key}`)}
                </option>
              ))}
            </select>
            <div className="seg w-full">
              {(["dial", "readout", "bar", "spark"] as GadgetKind[]).map((k) => (
                <button key={k} className="flex-1" data-on={custom.kind === k} onClick={() => setCustom({ ...custom, kind: k })}>
                  {t(`gadget.kind.${k}`)}
                </button>
              ))}
            </div>
            <button
              className="btn btn-primary h-6"
              onClick={() => {
                addGadget(custom.kind, custom.field);
                setOpen(false);
              }}
            >
              {t("gadget.addOne")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
