// The 3D drone with its labels. Loaded on its own (three.js is only fetched
// when a drone is shown): use it through ./index.tsx.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import type { Telemetry } from "../../lib/core";
import type { DroneModel } from "../../lib/droneModel";
import { placeLabels, type LabelSpot } from "../../lib/labelLayout";
import { live as liveStore, useApp } from "../../lib/store";
import type { Anchor } from "./build";
import { HOME, Stage } from "./scene";

export interface StageLabel {
  id: Anchor;
  title: string;
  text: string;
  tone: "ok" | "todo" | "off" | "plain";
}

export interface DroneStageProps {
  model: DroneModel;
  accent: string;
  /** Hidden: kept, but not drawn. */
  hidden?: boolean;
  labels?: StageLabel[];
  /** The label that is open, and the part the camera goes to. */
  active?: Anchor | null;
  onPick?: (id: Anchor) => void;
  /** Arrows and names on the motors. */
  motors?: { name: (test: number) => string; active: number | null; onPick: ((test: number) => void) | null } | null;
  /** Called on every screen frame, with the stage to move (attitude, propellers). */
  live?: (stage: Stage, tel: Telemetry | null) => void;
  /** Turns slowly by itself. */
  idle?: boolean;
  /** In the air: no floor, no shadow under it. */
  floating?: boolean;
  zoom?: number;
  onFail?: () => void;
  className?: string;
}

/** From where a part is seen best. */
const VIEWS: Partial<Record<Anchor, { az: number; el: number; zoom: number }>> = {
  gps: { az: 150, el: 34, zoom: 1.12 },
  autopilot: { az: 205, el: 46, zoom: 1.15 },
  battery: { az: 200, el: 50, zoom: 1.12 },
  radio: { az: 140, el: 28, zoom: 1.12 },
  servos: { az: 28, el: 38, zoom: 1.05 },
  airspeed: { az: 235, el: 24, zoom: 1.12 },
  gimbal: { az: 205, el: 6, zoom: 1.2 },
  rangefinder: { az: 160, el: -9, zoom: 1.2 },
  parachute: { az: 150, el: 40, zoom: 1.12 },
};
/** Motors: from behind, so left and right are the pilot's. */
const MOTOR_VIEW = { az: 12, el: 56, zoom: 1 };
/** A label's widest and narrowest. */
const [LW_MAX, LW_MIN] = [168, 124];
const LH = 50;

export default function DroneStage({ model, accent, hidden = false, labels = [], active = null, onPick, motors = null, live, idle = false, floating = false, zoom = 1, onFail, className = "" }: DroneStageProps) {
  const { t } = useTranslation();
  const theme = useApp((s) => s.settings.theme);
  const box = useRef<HTMLDivElement>(null);
  const holder = useRef<HTMLDivElement>(null);
  const stage = useRef<Stage | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [spots, setSpots] = useState<LabelSpot[]>([]);
  const [turned, setTurned] = useState(false);
  const lines = useRef(new Map<string, { line: SVGLineElement | null; dot: SVGCircleElement | null }>());
  const names = useRef(new Map<number, HTMLElement | null>());
  const ids = labels.map((l) => l.id).join();

  const props = useRef({ live, onFail, spots, motors, onPick });
  props.current = { live, onFail, spots, motors, onPick };

  useEffect(() => {
    // A canvas of its own each time: one whose 3D context was given back can't draw again.
    const c = document.createElement("canvas");
    c.className = "block w-full h-full";
    let s: Stage;
    try {
      s = new Stage(c);
    } catch {
      // No WebGL here: the page works without the picture.
      props.current.onFail?.();
      return;
    }
    stage.current = s;
    const lost = (e: Event) => {
      e.preventDefault();
      props.current.onFail?.();
    };
    c.addEventListener("webglcontextlost", lost);
    holder.current!.append(c);
    s.onDraw = () => {
      const at = s.anchors();
      for (const spot of props.current.spots) {
        const p = at[spot.id as Anchor];
        const el = lines.current.get(spot.id);
        if (!p || !el) continue;
        const q = s.project(p);
        el.line?.setAttribute("x2", q.x.toFixed(1));
        el.line?.setAttribute("y2", q.y.toFixed(1));
        el.dot?.setAttribute("cx", q.x.toFixed(1));
        el.dot?.setAttribute("cy", q.y.toFixed(1));
      }
      for (const h of s.hubs()) {
        const el = h.rotor.test === null ? null : names.current.get(h.rotor.test);
        if (!el) continue;
        const q = s.project(h.at);
        el.style.transform = `translate(${q.x.toFixed(1)}px,${q.y.toFixed(1)}px) translate(-50%,-50%)`;
      }
      // It may have turned under a mouse that rests.
      if (mouse.current) relook();
    };
    return () => {
      c.removeEventListener("webglcontextlost", lost);
      stage.current = null;
      c.remove();
      s.dispose();
    };
  }, []);

  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const key = JSON.stringify(model);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shape = useMemo(() => model, [key]);
  useEffect(() => stage.current?.setModel(shape, accent), [shape, accent]);
  useEffect(() => stage.current?.setTheme(theme === "light"), [theme]);
  useEffect(() => stage.current?.setFloating(floating), [floating]);
  useEffect(() => stage.current?.setPaused(hidden), [hidden]);

  const half = Math.ceil(labels.length / 2);
  // Narrower labels rather than a second row.
  const lw = Math.max(LW_MIN, Math.min(LW_MAX, Math.floor((size.w - 32) / Math.max(1, half))));
  const rows = labels.length ? Math.ceil(half / Math.max(1, Math.floor((size.w - 32) / lw))) : 0;
  const pad = labels.length ? 20 + rows * LH : 10;
  const place = () => {
    const s = stage.current;
    if (!s || !size.w) return;
    const at = s.anchors();
    const parts = ids ? (ids.split(",") as Anchor[]).filter((id) => at[id]).map((id) => ({ id, ...s.project(at[id]!, true) })) : [];
    setSpots(placeLabels(parts, { w: size.w, h: size.h, lw, lh: LH, margin: 16, inner: s.extent() }));
  };
  const showMotors = !!motors;
  useEffect(() => {
    const s = stage.current;
    if (!s || !size.w || !size.h) return;
    s.resize(size.w, size.h, pad);
    const view = showMotors ? MOTOR_VIEW : ((active && VIEWS[active]) ?? { ...HOME, zoom });
    s.look({ ...view, anchor: showMotors ? null : active }, first.current);
    first.current = false;
    setTurned(false);
    place();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size, pad, active, showMotors, shape, ids, zoom]);
  const first = useRef(true);
  useEffect(() => stage.current?.showArcs(showMotors), [showMotors, shape, accent]);
  useEffect(() => stage.current?.setActive(motors?.active ?? null), [motors?.active, shape, accent]);
  // New labels are drawn at once, without waiting for the drone to move.
  useEffect(() => stage.current?.onDraw(), [spots, showMotors, shape]);

  // What is live: attitude, propellers, and the slow turn.
  useEffect(() => {
    if (hidden) return;
    let id = 0;
    let last = performance.now();
    const calm = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const loop = (now: number) => {
      const s = stage.current;
      if (s) {
        props.current.live?.(s, liveStore.t);
        if (idle && !dragging.current && !calm) s.orbit(-5 * Math.min(0.05, (now - last) / 1000), 0);
      }
      last = now;
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, [hidden, idle]);

  /** The part under the mouse, on the drone or by its label: both light up. */
  const [hover, setHover] = useState<Anchor | null>(null);
  /** The motor a click would spin: it alone lights up. */
  const [hoverMotor, setHoverMotor] = useState<number | null>(null);
  useEffect(() => stage.current?.setGlow(hoverMotor === null ? hover : "motors", hoverMotor), [hover, hoverMotor, shape, accent]);
  // Labels gone from under the mouse (another vehicle, another page).
  useEffect(() => setHover(null), [ids, hidden]);
  const partAt = (x: number, y: number) => (props.current.onPick ? (stage.current?.partAt(x, y, props.current.spots.map((s) => s.id as Anchor)) ?? null) : null);
  const looking = useRef(0);
  const mouse = useRef<{ x: number; y: number } | null>(null);
  // Once per frame, however often the mouse reports or the drone is drawn.
  const relook = () => {
    cancelAnimationFrame(looking.current);
    looking.current = requestAnimationFrame(() => {
      if (dragging.current || !mouse.current) return;
      const { x, y } = mouse.current;
      const m = props.current.motors?.onPick ? (stage.current?.hit(x, y) ?? null) : null;
      setHoverMotor(m);
      setHover(m === null ? partAt(x, y) : null);
    });
  };
  const onHover = (e: React.PointerEvent) => {
    if (e.pointerType === "touch" || dragging.current) return;
    const r = box.current!.getBoundingClientRect();
    mouse.current = { x: e.clientX - r.left, y: e.clientY - r.top };
    relook();
  };
  const onLeave = () => {
    mouse.current = null;
    cancelAnimationFrame(looking.current);
    setHover(null);
    setHoverMotor(null);
  };
  useEffect(() => () => cancelAnimationFrame(looking.current), []);

  const dragging = useRef(false);
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const s = stage.current;
    if (!s) return;
    const r = box.current!.getBoundingClientRect();
    const start = { x: e.clientX, y: e.clientY };
    let last = start;
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 4) return;
      if (!moved) {
        setHover(null);
        setHoverMotor(null);
      }
      moved = dragging.current = true;
      s.orbit(-(ev.clientX - last.x) * 0.4, (ev.clientY - last.y) * 0.3);
      last = { x: ev.clientX, y: ev.clientY };
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      dragging.current = false;
      if (moved) {
        setTurned(true);
        place();
        return;
      }
      const m = props.current.motors;
      const hit = m?.onPick ? s.hit(start.x - r.left, start.y - r.top) : null;
      if (hit !== null) return m!.onPick!(hit);
      const part = partAt(start.x - r.left, start.y - r.top);
      if (part) props.current.onPick!(part);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  const home = () => {
    const view = showMotors ? MOTOR_VIEW : ((active && VIEWS[active]) ?? { ...HOME, zoom });
    stage.current?.look({ ...view, anchor: showMotors ? null : active });
    setTurned(false);
    place();
  };

  return (
    <div ref={box} className={`relative overflow-hidden select-none ${className}`} dir="ltr" data-testid="drone-stage">
      <div ref={holder} className={`absolute inset-0 active:cursor-grabbing touch-none ${hover || hoverMotor !== null ? "cursor-pointer" : "cursor-grab"}`} onPointerDown={onDown} onPointerMove={onHover} onPointerLeave={onLeave} data-hover={hover ?? (hoverMotor === null ? undefined : `motor-${hoverMotor}`)} aria-hidden />
      <svg className="absolute inset-0 w-full h-full pointer-events-none" aria-hidden>
        {spots.map((s) => {
          const on = s.id === active || s.id === hover;
          return (
            <g key={s.id} stroke={on ? "var(--primary)" : "var(--muted)"}>
              <line
                ref={(el) => {
                  lines.current.set(s.id, { ...(lines.current.get(s.id) ?? { dot: null }), line: el });
                }}
                x1={s.lineX}
                y1={s.lineY}
                x2={s.lineX}
                y2={s.lineY}
                strokeWidth={on ? 1.8 : 1.2}
                strokeOpacity={on ? 1 : motors ? 0.4 : 0.8}
              />
              <circle
                ref={(el) => {
                  lines.current.set(s.id, { ...(lines.current.get(s.id) ?? { line: null }), dot: el });
                }}
                r={s.id === hover ? 6 : 4}
                fill={on ? "var(--primary)" : "#fff"}
                stroke="#111214"
                strokeWidth={1.5}
              />
            </g>
          );
        })}
      </svg>
      {spots.map((s) => {
        const l = labels.find((x) => x.id === s.id);
        if (!l) return null;
        const on = s.id === active;
        return (
          <button
            key={s.id}
            className={`absolute text-left px-1.5 py-1 -ml-1.5 rounded-md focus-visible:outline-1 focus-visible:outline-primary ${l.id === hover ? "bg-fg/6" : ""}`}
            style={{ left: s.left, top: s.top, width: lw - 8 }}
            onClick={() => onPick?.(l.id)}
            onPointerEnter={() => setHover(l.id)}
            onPointerLeave={() => setHover(null)}
            onFocus={() => setHover(l.id)}
            onBlur={() => setHover(null)}
            aria-pressed={on}
            data-part={l.id}
            dir="auto"
          >
            {/* Its own ground: a line to a label in the row behind goes under it, not through it. */}
            <span className={`block w-fit max-w-full bg-bg/80 ${lw < 134 ? "text-[11.5px]" : "text-[13px]"} font-semibold truncate ${on || l.id === hover ? "text-primary" : "text-fg"}`}>{l.title}</span>
            <span className={`block w-fit max-w-full bg-bg/80 text-[11.5px] truncate ${l.tone === "todo" ? "text-warn" : "text-muted"}`} title={l.text}>
              {l.text}
            </span>
          </button>
        );
      })}
      {motors &&
        model.rotors.map(
          (r) =>
            r.test !== null && (
              <span
                key={r.test}
                ref={(el) => {
                  names.current.set(r.test!, el);
                }}
                className={`absolute left-0 top-0 min-w-[22px] h-[22px] px-1 rounded-full grid place-items-center text-[12px] font-bold pointer-events-none ${motors.active === r.test ? "bg-primary text-primary-fg" : "bg-[#111214] text-white border border-white/50"} ${r.below ? "mt-6" : ""}`}
              >
                {motors.name(r.test)}
              </span>
            ),
        )}
      {turned && !idle && (
        <button className="btn absolute end-3 bottom-3 h-7 w-7 p-0" onClick={home} title={t("droneStage.reset")}>
          <RotateCcw size={14} />
        </button>
      )}
    </div>
  );
}
