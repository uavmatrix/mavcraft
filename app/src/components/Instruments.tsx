// Round cockpit instruments: attitude indicator, round gauge (any value, with
// airspeed, vertical speed, altimeter, battery, RPM, G-meter … presets),
// compass / HSI, turn coordinator and clock. Drawn as SVG with a metal bezel,
// a glass reflection and an OFF flag while their data is missing. Values come
// from `live.t` (the active vehicle) in an animation-frame loop that writes
// straight to the DOM, so telemetry never re-renders React. Options and maths
// are in lib/instruments.ts.
import { useContext, useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Boxes, Copy, ListTree, Lock, LockOpen, Palette, RotateCcw, Settings2, Trash2 } from "lucide-react";
import { field, fieldLabel, fmtValue, isMav, type Field } from "../lib/fields";
import { live, type GadgetCfg } from "../lib/store";
import { isStale } from "../lib/staleness";
import { setAttr, setStyle, setText } from "../lib/domWrite";
import { detailScale, labelColor, labelScale, valueOpacity, valueScale } from "../lib/gadgetLook";
import { prefs, toDisplay, unitOf, unitsSig, useUnits } from "../lib/units";
import {
  STANDARD_RATE,
  altHands,
  angleDiff,
  arcD,
  at,
  bandAt,
  bandColor,
  bearingTo,
  deviationDots,
  rightOfTrack,
  fmtTimer,
  gaugeBands,
  armTime,
  opt,
  pressureAlt,
  scaleStart,
  slipBall,
  turnRate,
  valueAngle,
  type InstKind,
} from "../lib/instruments";
import { Item, MenuBox, MoveItems, Sep } from "./GadgetMenu";
import type { GadgetActions } from "./GadgetMenu";
import { isolate } from "../lib/bidi";
import { EXAMPLE_ARMED_S, EXAMPLE_T, ExampleValues, exampleValue } from "../lib/gadgetExample";

const C = 100;
const D2R = Math.PI / 180;
const SANS = 'Inter, "Segoe UI", Roboto, system-ui, sans-serif';
const NUM = '"JetBrains Mono", "Roboto Mono", ui-monospace, monospace';

export type InstMenuAt = { x: number; y: number };

/** Calls `draw` every animation frame with the active vehicle's telemetry. */
function useFrame(draw: (dt: number, now: number) => void) {
  const ref = useRef(draw);
  ref.current = draw;
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      ref.current(dt, now);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
}

/** Exponential smoothing toward `target` (rate per second). */
const ease = (cur: number, target: number, dt: number, rate = 12) => (isFinite(cur) ? cur + (target - cur) * (1 - Math.exp(-dt * rate)) : target);
/** Same for angles in degrees, the short way round. */
const easeAngle = (cur: number, target: number, dt: number, rate = 12) => (isFinite(cur) ? cur + angleDiff(cur, target) * (1 - Math.exp(-dt * rate)) : target);
/** An angle in -180..180. */
const wrap180 = (a: number) => (isFinite(a) ? ((((a + 180) % 360) + 360) % 360) - 180 : a);
const r1 = (v: number) => Math.round(v * 10) / 10;

// ---------------------------------------------------------------- shared look

/** Gradients and filters, with ids of their own (several instruments share a page). */
function Defs({ id, face }: { id: string; face: string }) {
  return (
    <defs>
      <linearGradient id={`${id}-bezel`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#6d737a" />
        <stop offset="0.18" stopColor="#3b4046" />
        <stop offset="0.5" stopColor="#1c1f23" />
        <stop offset="0.82" stopColor="#30353a" />
        <stop offset="1" stopColor="#5a6067" />
      </linearGradient>
      <linearGradient id={`${id}-bezelIn`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#0b0c0e" />
        <stop offset="1" stopColor="#2b2f34" />
      </linearGradient>
      <radialGradient id={`${id}-face`} cx="0.5" cy="0.42" r="0.62">
        <stop offset="0" stopColor={face} stopOpacity="1" />
        <stop offset="0.75" stopColor={face} />
        <stop offset="1" stopColor="#000" />
      </radialGradient>
      <linearGradient id={`${id}-glass`} x1="0" y1="0" x2="0.35" y2="1">
        <stop offset="0" stopColor="#fff" stopOpacity="0.20" />
        <stop offset="0.55" stopColor="#fff" stopOpacity="0.03" />
        <stop offset="1" stopColor="#fff" stopOpacity="0" />
      </linearGradient>
      <radialGradient id={`${id}-hub`} cx="0.35" cy="0.3" r="0.8">
        <stop offset="0" stopColor="#8a9098" />
        <stop offset="0.6" stopColor="#2a2e33" />
        <stop offset="1" stopColor="#0c0d0f" />
      </radialGradient>
      <radialGradient id={`${id}-shade`} cx="0.5" cy="0.5" r="0.5">
        <stop offset="0.82" stopColor="#000" stopOpacity="0" />
        <stop offset="1" stopColor="#000" stopOpacity="0.55" />
      </radialGradient>
      <linearGradient id={`${id}-plate`} x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#2b2f34" />
        <stop offset="1" stopColor="#15171a" />
      </linearGradient>
      <filter id={`${id}-drop`} x="-20%" y="-20%" width="140%" height="140%">
        <feDropShadow dx="1.2" dy="1.8" stdDeviation="1.2" floodColor="#000" floodOpacity="0.55" />
      </filter>
      <pattern id={`${id}-flag`} width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="8" height="8" fill="#d8322a" />
        <rect width="4" height="8" fill="#f2f2f2" />
      </pattern>
    </defs>
  );
}

/** Mounting plate (optional), bezel ring and the face. Draws under the dial. */
function Frame({ id, g }: { id: string; g: GadgetCfg }) {
  const plate = opt(g, "plate");
  const bezel = opt(g, "bezel");
  return (
    <>
      {plate && (
        <g>
          <rect x="1" y="1" width="198" height="198" rx="14" fill={`url(#${id}-plate)`} stroke="#000" strokeOpacity="0.6" />
          {[
            [13, 13],
            [187, 13],
            [13, 187],
            [187, 187],
          ].map(([x, y]) => (
            <g key={`${x}${y}`}>
              <circle cx={x} cy={y} r="5" fill={`url(#${id}-hub)`} stroke="#000" strokeWidth="0.6" />
              <path d={`M${x - 3.4} ${y + 1}L${x + 3.4} ${y - 1}`} stroke="#0a0a0a" strokeWidth="1.1" />
            </g>
          ))}
        </g>
      )}
      {bezel && (
        <>
          <circle cx={C} cy={C} r="99" fill={`url(#${id}-bezel)`} />
          <circle cx={C} cy={C} r="93.5" fill={`url(#${id}-bezelIn)`} />
        </>
      )}
      <circle cx={C} cy={C} r={bezel ? 92 : 98} fill={`url(#${id}-face)`} />
    </>
  );
}

/** Glass reflection and the inner shadow of the bezel. Draws over the dial. */
function Glass({ id, g }: { id: string; g: GadgetCfg }) {
  const r = opt(g, "bezel") ? 92 : 98;
  return (
    <g pointerEvents="none">
      <circle cx={C} cy={C} r={r} fill={`url(#${id}-shade)`} />
      {opt(g, "glare") && <path d={`M${C - r * 0.86} ${C - r * 0.2}A${r} ${r} 0 0 1 ${C + r * 0.86} ${C - r * 0.2}Q${C} ${C - r * 0.52} ${C - r * 0.86} ${C - r * 0.2}Z`} fill={`url(#${id}-glass)`} />}
    </g>
  );
}

/** The red and white OFF flag, shown while there is nothing to show. */
function OffFlag({ id, flagRef, x = 118, y = 62 }: { id: string; flagRef: React.RefObject<SVGGElement | null>; x?: number; y?: number }) {
  const { t } = useTranslation();
  return (
    <g ref={flagRef} display="none" transform={`rotate(-12 ${x + 17} ${y + 8})`} filter={`url(#${id}-drop)`} data-inst-off>
      <rect x={x} y={y} width="34" height="16" rx="1.5" fill={`url(#${id}-flag)`} stroke="#000" strokeWidth="0.6" />
      <rect x={x + 5} y={y + 3.5} width="24" height="9" fill="#d8322a" />
      <text x={x + 17} y={y + 11} textAnchor="middle" fontSize="8" fontWeight="800" fill="#fff" fontFamily={SANS} letterSpacing="0.06em">
        {t("instruments.off")}
      </text>
    </g>
  );
}

/** A needle hub with a domed cap. */
function Hub({ id, r = 7 }: { id: string; r?: number }) {
  return (
    <>
      <circle cx={C} cy={C} r={r + 1.5} fill="#000" opacity="0.5" />
      <circle cx={C} cy={C} r={r} fill={`url(#${id}-hub)`} stroke="#000" strokeWidth="0.6" />
    </>
  );
}

/** A value's weight, font and colour from Appearance, else the instrument's own. */
function valueLook(g: GadgetCfg, font: string, fill = "#fff") {
  const l = g.look;
  return {
    fontWeight: l?.valueWeight ?? 700,
    fontFamily: l?.valueFont === "mono" ? NUM : l?.valueFont === "sans" ? SANS : font,
    fill: l?.valueTint ? "var(--primary)" : fill,
    opacity: valueOpacity(l),
  };
}

const show = (el: Element | null, on: boolean) => el && setAttr(el, "display", on ? "inline" : "none");

// ---------------------------------------------------------------- the gadget

export function Instrument({
  g,
  actions,
  menu,
  setMenu,
  onSettings,
  returnFocus,
}: {
  g: GadgetCfg;
  actions: GadgetActions;
  menu: InstMenuAt | null;
  setMenu: (m: InstMenuAt | null) => void;
  onSettings: () => void;
  returnFocus: () => void;
}) {
  const kind = g.kind as InstKind;
  useUnits(unitsSig);
  return (
    <div
      className="absolute inset-0"
      data-instrument={kind}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      {kind === "attitude" && <Attitude g={g} />}
      {kind === "gauge" && <Gauge g={g} />}
      {kind === "compass" && <Compass g={g} />}
      {kind === "turn" && <Turn g={g} />}
      {kind === "clock" && <Clock g={g} />}
      {menu && <InstMenu g={g} at={menu} actions={actions} onSettings={onSettings} onClose={() => setMenu(null)} returnFocus={returnFocus} />}
    </div>
  );
}

function Svg({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <svg viewBox="0 0 200 200" className="absolute inset-0 w-full h-full" role="img" aria-label={label} style={{ fontFamily: SANS }}>
      {children}
    </svg>
  );
}

// ---------------------------------------------------------------- attitude

function Attitude({ g }: { g: GadgetCfg }) {
  const example = useContext(ExampleValues);
  const { t } = useTranslation();
  const id = useId().replace(/:/g, "");
  const roll = useRef<SVGGElement>(null);
  const pitch = useRef<SVGGElement>(null);
  const ball = useRef<SVGCircleElement>(null);
  const hdg = useRef<SVGTextElement>(null);
  const rp = useRef<SVGTextElement>(null);
  const flag = useRef<SVGGElement>(null);
  const sm = useRef({ r: NaN, p: NaN, b: NaN, h: NaN });
  const step = opt(g, "ladderStep") ?? 10;
  const ladder = opt(g, "ladder");
  const nums = opt(g, "ladderNums");
  const sky = opt(g, "sky")!;
  const ground = opt(g, "ground")!;
  const horizon = opt(g, "horizon")!;
  const sym = opt(g, "symbolColor")!;
  const marks = opt(g, "marks")!;
  const slip = opt(g, "slip");
  const heading = opt(g, "heading");
  const readout = opt(g, "readout");
  const ds = detailScale(g.look);
  const vs = valueScale(g.look);
  const R = 74; // the horizon disk
  const ppd = R / 32; // pixels per degree of pitch
  useFrame((dt) => {
    const tel = example ? EXAMPLE_T : live.t;
    const ok = !!tel && (example || !isStale(tel, live.at, performance.now()));
    show(flag.current, ok ? false : !!opt(g, "flag"));
    if (!tel) return;
    const s = sm.current;
    // Roll wraps at ±180°: ease the short way round, so rolling through inverted doesn't sweep through level.
    s.r = wrap180(easeAngle(s.r, tel.roll / D2R, dt, 16));
    s.p = ease(s.p, tel.pitch / D2R, dt, 16);
    s.b = ease(s.b, slipBall(tel), dt, 6);
    s.h = easeAngle(s.h, tel.heading, dt, 10);
    if (roll.current) setAttr(roll.current, "transform", `rotate(${r1(-s.r)} ${C} ${C})`);
    if (pitch.current) setAttr(pitch.current, "transform", `translate(0 ${r1(Math.max(-60, Math.min(60, s.p)) * ppd)})`);
    if (ball.current) setAttr(ball.current, "cx", String(r1(C + s.b * 22)));
    if (hdg.current) setText(hdg.current, isolate(`${String(Math.round(((s.h % 360) + 360) % 360) % 360).padStart(3, "0")}°`));
    if (rp.current) setText(rp.current, isolate(`R ${Math.round(s.r)}°  P ${Math.round(s.p)}°`));
  });
  // Pitch ladder: majors every `step` with numbers, halves between.
  const rungs: { deg: number; major: boolean }[] = [];
  for (let d = -60; d <= 60; d += step / 2) if (d !== 0) rungs.push({ deg: d, major: d % step === 0 });
  const rollTicks = [10, 20, 30, 45, 60].flatMap((a) => [a, -a]);
  return (
    <Svg label={t("instruments.kind.attitude")}>
      <Defs id={id} face="#101214" />
      <linearGradient id={`${id}-sky`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor={shade(sky, -0.35)} />
        <stop offset="1" stopColor={shade(sky, 0.18)} />
      </linearGradient>
      <linearGradient id={`${id}-gnd`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor={shade(ground, 0.12)} />
        <stop offset="1" stopColor={shade(ground, -0.45)} />
      </linearGradient>
      <clipPath id={`${id}-in`}>
        <circle cx={C} cy={C} r={R} />
      </clipPath>
      <clipPath id={`${id}-ring`}>
        <circle cx={C} cy={C} r={opt(g, "bezel") ? 92 : 98} />
      </clipPath>
      <Frame id={id} g={g} />
      {/* The bank ring turns with the aircraft: sky and ground halves with the roll marks. */}
      <g ref={roll} transform={`rotate(0 ${C} ${C})`}>
        <g clipPath={`url(#${id}-ring)`}>
          <rect x="-20" y="-20" width="240" height="120" fill={shade(sky, -0.25)} />
          <rect x="-20" y="100" width="240" height="120" fill={shade(ground, -0.3)} />
          <line x1="-20" y1={C} x2="220" y2={C} stroke={horizon} strokeWidth="1.2" opacity="0.8" />
        </g>
        {opt(g, "rollScale") && (
          <g stroke={marks} strokeLinecap="round">
            {rollTicks.map((a) => {
              const long = a % 30 === 0;
              const [x0, y0] = at(C, C, R + 2, a);
              const [x1, y1] = at(C, C, R + (long ? 14 : 9), a);
              return Math.abs(a) === 45 ? (
                <path key={a} d={tri(C, C, R + 3, a, 4.5, 7)} fill={marks} stroke="none" />
              ) : (
                <line key={a} x1={x0} y1={y0} x2={x1} y2={y1} strokeWidth={long ? 2.4 : 1.6} />
              );
            })}
            <path d={tri(C, C, R + 2, 0, 6, 10, true)} fill={marks} stroke="none" />
          </g>
        )}
        {/* The horizon disk: sky, ground, horizon line and pitch ladder. */}
        <g clipPath={`url(#${id}-in)`}>
          <g ref={pitch}>
            <rect x="0" y={C - 400} width="200" height="400" fill={`url(#${id}-sky)`} />
            <rect x="0" y={C} width="200" height="400" fill={`url(#${id}-gnd)`} />
            <line x1="0" y1={C} x2="200" y2={C} stroke={horizon} strokeWidth="1.6" />
            {ladder &&
              rungs.map(({ deg, major }) => {
                const y = C - deg * ppd;
                const w = major ? 22 : 10;
                return (
                  <g key={deg}>
                    <line x1={C - w} y1={y} x2={C + w} y2={y} stroke={marks} strokeWidth={major ? 1.6 : 1.1} />
                    {major && nums && (
                      <>
                        <text x={C - w - 4} y={y + 3.4} textAnchor="end" fontSize={9 * ds} fill={marks} fontWeight="600" fontFamily={NUM}>
                          {Math.abs(deg)}
                        </text>
                        <text x={C + w + 4} y={y + 3.4} textAnchor="start" fontSize={9 * ds} fill={marks} fontWeight="600" fontFamily={NUM}>
                          {Math.abs(deg)}
                        </text>
                      </>
                    )}
                  </g>
                );
              })}
          </g>
        </g>
        <circle cx={C} cy={C} r={R} fill="none" stroke="#000" strokeOpacity="0.55" strokeWidth="1.5" />
      </g>
      {/* Fixed: the sky pointer at the top and the aircraft symbol. */}
      {opt(g, "rollPointer") && <path d={tri(C, C, R - 1, 0, 6.5, 11)} fill={sym} stroke="#000" strokeWidth="0.8" filter={`url(#${id}-drop)`} />}
      <g filter={`url(#${id}-drop)`}>
        <AircraftSymbol kind={opt(g, "symbol") ?? "wings"} color={sym} />
      </g>
      {slip && (
        <g>
          <rect x={C - 30} y={152} width="60" height="13" rx="6.5" fill="#0a0b0c" fillOpacity="0.75" stroke={marks} strokeOpacity="0.5" strokeWidth="0.8" />
          <line x1={C - 8} y1={152} x2={C - 8} y2={165} stroke={marks} strokeWidth="1" opacity="0.8" />
          <line x1={C + 8} y1={152} x2={C + 8} y2={165} stroke={marks} strokeWidth="1" opacity="0.8" />
          <circle ref={ball} cx={C} cy={158.5} r="5.2" fill="#f5f5f5" stroke="#000" strokeWidth="0.6" />
        </g>
      )}
      {heading && (
        <g>
          <rect x={C - 20} y={slip ? 168 : 160} width="40" height="15" rx="3" fill="#0a0b0c" stroke={marks} strokeOpacity="0.5" strokeWidth="0.8" />
          <text ref={hdg} x={C} y={(slip ? 168 : 160) + 11.2} textAnchor="middle" fontSize={10.5 * vs} {...valueLook(g, NUM)}>
            ---°
          </text>
        </g>
      )}
      {readout && (
        <text ref={rp} x={C} y={46} textAnchor="middle" fontSize={8 * ds} fill="#fff" fontFamily={NUM} fontWeight="600" stroke="#000" strokeWidth="2" paintOrder="stroke">
          R 0° P 0°
        </text>
      )}
      <InstLabel g={g} y={opt(g, "heading") ? 46 : 140} fallback="" />
      <Glass id={id} g={g} />
      <OffFlag id={id} flagRef={flag} />
    </Svg>
  );
}

/** A triangle at `r` from the centre at angle `deg`, pointing outward (or inward with `out`). */
function tri(cx: number, cy: number, r: number, deg: number, half: number, h: number, out = false) {
  const [tx, ty] = at(cx, cy, out ? r + h : r, deg);
  const [bx, by] = at(cx, cy, out ? r : r + h, deg);
  const nx = Math.cos(deg * D2R) * half;
  const ny = Math.sin(deg * D2R) * half;
  return `M${tx.toFixed(2)} ${ty.toFixed(2)}L${(bx + nx).toFixed(2)} ${(by + ny).toFixed(2)}L${(bx - nx).toFixed(2)} ${(by - ny).toFixed(2)}Z`;
}

function AircraftSymbol({ kind, color }: { kind: "wings" | "chevron" | "delta"; color: string }) {
  if (kind === "chevron")
    return <path d={`M${C - 34} ${C + 9}L${C} ${C - 3}L${C + 34} ${C + 9}L${C + 26} ${C + 9}L${C} ${C + 2}L${C - 26} ${C + 9}Z`} fill={color} stroke="#000" strokeWidth="0.8" strokeLinejoin="round" />;
  if (kind === "delta")
    return (
      <>
        <path d={`M${C} ${C - 6}L${C + 22} ${C + 10}L${C} ${C + 5}L${C - 22} ${C + 10}Z`} fill={color} stroke="#000" strokeWidth="0.8" strokeLinejoin="round" />
        <rect x={C - 48} y={C - 2} width="16" height="4" rx="1" fill={color} stroke="#000" strokeWidth="0.6" />
        <rect x={C + 32} y={C - 2} width="16" height="4" rx="1" fill={color} stroke="#000" strokeWidth="0.6" />
      </>
    );
  return (
    <>
      <path d={`M${C - 46} ${C - 2.2}H${C - 16}L${C - 9} ${C + 6}H${C - 13.5}L${C - 18} ${C + 2.2}H${C - 46}Z`} fill={color} stroke="#000" strokeWidth="0.8" strokeLinejoin="round" />
      <path d={`M${C + 46} ${C - 2.2}H${C + 16}L${C + 9} ${C + 6}H${C + 13.5}L${C + 18} ${C + 2.2}H${C + 46}Z`} fill={color} stroke="#000" strokeWidth="0.8" strokeLinejoin="round" />
      <circle cx={C} cy={C} r="3" fill={color} stroke="#000" strokeWidth="0.8" />
    </>
  );
}

/** Lighter (k > 0) or darker (k < 0) version of a #rrggbb colour; other colours as they are. */
export function shade(c: string, k: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(c);
  if (!m) return c;
  const n = parseInt(m[1], 16);
  const ch = (v: number) => Math.round(k >= 0 ? v + (255 - v) * k : v * (1 + k));
  const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(ch);
  return `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/** The instrument's own label (or `fallback`), small and spaced like a printed dial. */
function InstLabel({ g, y, fallback, size = 9 }: { g: GadgetCfg; y: number; fallback: string; size?: number }) {
  const text = opt(g, "label") ?? fallback;
  if (!text) return null;
  return (
    <text x={C} y={y} textAnchor="middle" fontSize={size * labelScale(g.look)} fontWeight="700" letterSpacing="0.14em" fill={labelColor(g.look) ?? opt(g, "marks")} opacity={labelColor(g.look) ? 1 : 0.8}>
      {text.toUpperCase()}
    </text>
  );
}

// ---------------------------------------------------------------- gauge

function useField(k: string | undefined): Field | null {
  return k ? field(k) : null;
}

/** A field's value now (NaN while missing). */
function valueOf(f: Field | null, example = false): number {
  if (!f) return NaN;
  if (example) return exampleValue(f);
  const t = live.t;
  if (!t && !isMav(f.key)) return NaN;
  return f.get(t!);
}

function Gauge({ g }: { g: GadgetCfg }) {
  const example = useContext(ExampleValues);
  const { t } = useTranslation();
  const id = useId().replace(/:/g, "");
  const f = useField(g.field)!;
  const sub = useField(opt(g, "sub"));
  const style = opt(g, "style") ?? "both";
  const alti = style === "altimeter";
  const baro = alti && !!opt(g, "baro");
  const min = alti ? 0 : (g.min ?? f.min);
  const max = alti ? 10 : (g.max ?? f.max);
  const sweep = alti ? 360 : Math.max(60, Math.min(360, opt(g, "sweep") ?? 270));
  const gap = opt(g, "gap") ?? "bottom";
  const bands = alti ? [] : gaugeBands(opt(g, "bands"), { bad: f.bad, warn: g.warn ?? f.warn, crit: g.crit ?? f.crit }, min, max);
  // An altimeter's hands go round once per ten divisions, so its face always has ten.
  const ticks = alti ? 10 : Math.max(1, opt(g, "ticks") ?? 5);
  const minor = Math.max(0, opt(g, "minor") ?? 4);
  const nums = opt(g, "nums");
  const numDiv = opt(g, "numDiv") || 1;
  const ends = opt(g, "ends");
  const marks = opt(g, "marks")!;
  const needleColor = opt(g, "needle")!;
  const showValue = opt(g, "value");
  const showUnit = opt(g, "unit");
  const peaks = opt(g, "peaks");
  const decimals = opt(g, "decimals");
  const qnh = opt(g, "qnh") ?? 1013.25;
  const ds = detailScale(g.look);
  const vs = valueScale(g.look);
  const unit = baro ? unitOf("alt") : f.unit;
  const angle = (v: number) => valueAngle(v, min, max, sweep, gap);
  const start = scaleStart(sweep, gap);
  const arcStyle = style === "arc" || style === "both";
  const needleStyle = style === "needle" || style === "both";

  const needle = useRef<SVGGElement>(null);
  const hand2 = useRef<SVGGElement>(null);
  const hand3 = useRef<SVGGElement>(null);
  const prog = useRef<SVGPathElement>(null);
  const val = useRef<SVGTextElement>(null);
  const subVal = useRef<SVGTextElement>(null);
  const lo = useRef<SVGGElement>(null);
  const hi = useRef<SVGGElement>(null);
  const flag = useRef<SVGGElement>(null);
  const sm = useRef(NaN);
  const peak = useRef({ lo: Infinity, hi: -Infinity });
  useEffect(() => {
    peak.current = { lo: Infinity, hi: -Infinity };
  }, [g.field, peaks]);

  const sysid = useRef<number | null>(null);
  useFrame((dt) => {
    // Another vehicle's history isn't this one's: start the peaks and smoothing over.
    const sid = live.t?.sysid ?? null;
    if (sid !== sysid.current) {
      sysid.current = sid;
      peak.current = { lo: Infinity, hi: -Infinity };
      sm.current = NaN;
    }
    const raw = baro ? toDisplay("alt", pressureAlt(live.t?.press_abs ?? NaN, qnh), prefs()) : valueOf(f, example);
    const ok = isFinite(raw) && (example || !live.t || !isStale(live.t, live.at, performance.now()) || isMav(f.key));
    show(flag.current, !ok && !!opt(g, "flag"));
    if (val.current) setText(val.current, ok ? fmtValue(raw, decimals ?? (alti ? 0 : f.decimals), !baro && f.wrap) : "—");
    if (subVal.current && sub) {
      const v = valueOf(sub, example);
      setText(subVal.current, isFinite(v) ? `${fmtValue(v, sub.decimals, sub.wrap)} ${sub.unit}`.trim() : "—");
    }
    if (!ok) return;
    sm.current = ease(sm.current, raw, dt, alti ? 8 : 10);
    const v = sm.current;
    if (alti) {
      const [h100, h1000, h10000] = altHands(v);
      if (needle.current) setAttr(needle.current, "transform", `rotate(${r1(h100 * 360)} ${C} ${C})`);
      if (hand2.current) setAttr(hand2.current, "transform", `rotate(${r1(h1000 * 360)} ${C} ${C})`);
      if (hand3.current) setAttr(hand3.current, "transform", `rotate(${r1(h10000 * 360)} ${C} ${C})`);
      return;
    }
    const a = r1(angle(v));
    if (needle.current) setAttr(needle.current, "transform", `rotate(${a} ${C} ${C})`);
    if (prog.current) {
      setAttr(prog.current, "d", arcD(C, C, 80, start, Math.max(start + 0.2, a)));
      const b = bandAt(bands, raw);
      setStyle(prog.current as unknown as HTMLElement, "stroke", b ? bandColor(b.color) : "var(--primary)");
    }
    if (peaks) {
      const p = peak.current;
      p.lo = Math.min(p.lo, raw);
      p.hi = Math.max(p.hi, raw);
      if (lo.current) setAttr(lo.current, "transform", `rotate(${r1(angle(p.lo))} ${C} ${C})`);
      if (hi.current) setAttr(hi.current, "transform", `rotate(${r1(angle(p.hi))} ${C} ${C})`);
    }
  });

  // Scale marks.
  const n = ticks * (minor + 1);
  const full = sweep >= 360;
  const marksList = Array.from({ length: full ? n : n + 1 }, (_, i) => i);
  const numR = arcStyle && !needleStyle ? 66 : 62;
  const labelFor = (i: number) => {
    const v = min + ((max - min) * i) / ticks;
    if (alti) return String(i % 10);
    const shownV = v / numDiv;
    return String(+shownV.toFixed(Math.max(0, 2 - Math.floor(Math.log10(Math.abs(max / numDiv) || 1)))));
  };
  const centreValue = style === "arc";
  return (
    <Svg label={`${t("instruments.kind.gauge")}: ${fieldLabel(t, f.key)}`}>
      <Defs id={id} face={opt(g, "faceColor")!} />
      <Frame id={id} g={g} />
      {/* Colour bands and the value track. */}
      {arcStyle && <path d={arcD(C, C, 80, start, start + Math.min(359.99, sweep))} fill="none" stroke="#fff" strokeOpacity="0.09" strokeWidth="9" strokeLinecap={full ? "butt" : "round"} />}
      {bands.map((b, i) => {
        const a0 = angle(Math.min(b.from, b.to));
        const a1 = angle(Math.max(b.from, b.to));
        if (a1 - a0 < 0.1) return null;
        return <path key={i} d={arcD(C, C, arcStyle ? 89 : 82, a0, a1)} fill="none" stroke={bandColor(b.color)} strokeWidth={arcStyle ? 3 : 6} opacity="0.95" />;
      })}
      {arcStyle && <path ref={prog} d={arcD(C, C, 80, start, start + 0.2)} fill="none" stroke="var(--primary)" strokeWidth="9" strokeLinecap="round" style={{ filter: "drop-shadow(0 0 3px rgba(255,255,255,.18))" }} />}
      {/* Marks and numbers. */}
      <g stroke={marks} strokeLinecap="butt">
        {marksList.map((i) => {
          const major = i % (minor + 1) === 0;
          const mid = !major && minor >= 3 && i % (minor + 1) === (minor + 1) / 2;
          const deg = start + (i / n) * Math.min(360, sweep);
          const rOut = arcStyle ? 74 : 86;
          const [x0, y0] = at(C, C, rOut, deg);
          const [x1, y1] = at(C, C, rOut - (major ? 11 : mid ? 7.5 : 5), deg);
          return <line key={i} x1={x0} y1={y0} x2={x1} y2={y1} strokeWidth={major ? 2.4 : 1.1} opacity={major ? 1 : 0.85} />;
        })}
      </g>
      {(nums || alti) &&
        Array.from({ length: full ? ticks : ticks + 1 }, (_, i) => i).map((i) => {
          const deg = start + (i / ticks) * Math.min(360, sweep);
          const [x, y] = at(C, C, numR - (arcStyle && needleStyle ? 8 : 0), deg);
          return (
            <text key={i} x={x} y={y + 4.2 * ds} textAnchor="middle" fontSize={(alti ? 13 : 11.5) * ds} fontWeight="600" fill={marks} fontFamily={SANS}>
              {labelFor(i)}
            </text>
          );
        })}
      {ends && !full && (
        <>
          {[0, 1].map((e) => {
            const [x, y] = at(C, C, 60, e ? start + sweep : start);
            return (
              <text key={e} x={x} y={y + 5} textAnchor="middle" fontSize={14 * ds} fontWeight="700" fill={marks}>
                {ends[e]}
              </text>
            );
          })}
        </>
      )}
      {/* Words printed on the dial. */}
      {numDiv !== 1 && !alti && (
        <text x={C} y={centreValue ? 62 : 136} textAnchor="middle" fontSize={7.5 * ds} fill={marks} opacity="0.7" fontFamily={NUM}>
          ×{numDiv}
        </text>
      )}
      {showUnit && !centreValue && unit && (
        <text x={C} y={alti ? 71 : gap !== "bottom" ? 80 : 74} textAnchor="middle" fontSize={8.5 * ds} fill={marks} opacity="0.85" fontWeight="600" letterSpacing="0.08em">
          {unit.toUpperCase()}
        </text>
      )}
      {alti && (
        <g>
          <rect x="128" y="92" width="34" height="16" rx="2" fill="#050506" stroke={marks} strokeOpacity="0.5" strokeWidth="0.8" />
          <text x="145" y="103.6" textAnchor="middle" fontSize={8.5 * ds} fill="#fff" fontFamily={NUM} fontWeight="600">
            {baro ? Math.round(qnh) : f.key === "alt_rel" ? t("instruments.rel") : t("instruments.msl")}
          </text>
        </g>
      )}
      {/* Digits: a window under the hub, or big in the middle of an arc gauge. */}
      {showValue && !centreValue && (
        <g>
          <rect x={C - 26} y={alti ? 126 : 120} width="52" height="19" rx="3" fill="#050506" stroke={marks} strokeOpacity="0.45" strokeWidth="0.8" />
          <text ref={val} x={C} y={(alti ? 126 : 120) + 14} textAnchor="middle" fontSize={13 * vs} {...valueLook(g, NUM)} data-inst-value>
            —
          </text>
        </g>
      )}
      {centreValue && (
        <g>
          <text ref={showValue ? val : undefined} x={C} y={sub ? 102 : 108} textAnchor="middle" fontSize={30 * vs} {...valueLook(g, SANS, "var(--primary)")} data-inst-value>
            {showValue ? "—" : ""}
          </text>
          {showUnit && unit && (
            <text x={C + 0} y={sub ? 116 : 124} textAnchor="middle" fontSize={9 * ds} fill={marks} opacity="0.8" fontWeight="600">
              {unit}
            </text>
          )}
        </g>
      )}
      {sub && (
        <g>
          <rect x={C - 22} y={centreValue ? 124 : alti ? 148 : 143} width="44" height="15" rx="7.5" fill="#050506" stroke={marks} strokeOpacity="0.35" strokeWidth="0.8" />
          <text ref={subVal} x={C} y={(centreValue ? 124 : alti ? 148 : 143) + 10.8} textAnchor="middle" fontSize={9 * ds} fill="#fff" fontFamily={NUM} fontWeight="600">
            —
          </text>
        </g>
      )}
      {/* The label sits low, where the scale opens; with the opening elsewhere it goes up top. */}
      <InstLabel g={g} y={centreValue ? 160 : alti ? 59 : gap !== "bottom" && !full ? 64 : sub ? 175 : 165} fallback={fieldLabel(t, f.key)} />
      {/* Needles. */}
      {peaks && !alti && (
        <>
          <g ref={lo} transform={`rotate(${start} ${C} ${C})`}>
            <path d={`M${C - 1} ${C}L${C} ${C - 78}L${C + 1} ${C}Z`} fill="#ffb020" opacity="0.85" />
          </g>
          <g ref={hi} transform={`rotate(${start} ${C} ${C})`}>
            <path d={`M${C - 1} ${C}L${C} ${C - 78}L${C + 1} ${C}Z`} fill="#ffb020" opacity="0.85" />
          </g>
        </>
      )}
      {alti && (
        <>
          <g ref={hand3} filter={`url(#${id}-drop)`}>
            <path d={`M${C - 1} ${C}L${C} ${C - 84}L${C + 1} ${C}Z`} fill={needleColor} />
            <path d={`M${C - 5} ${C - 74}L${C} ${C - 86}L${C + 5} ${C - 74}Z`} fill={needleColor} />
          </g>
          <g ref={hand2} filter={`url(#${id}-drop)`}>
            <path d={`M${C - 5} ${C + 8}L${C - 6} ${C - 30}L${C} ${C - 46}L${C + 6} ${C - 30}L${C + 5} ${C + 8}Z`} fill={needleColor} stroke="#000" strokeWidth="0.6" />
          </g>
        </>
      )}
      {(needleStyle || alti) && (
        <g ref={needle} transform={`rotate(${start} ${C} ${C})`} filter={`url(#${id}-drop)`}>
          <path d={`M${C - 3.2} ${C + 16}L${C - 2.2} ${C - 52}L${C} ${C - (arcStyle ? 70 : 82)}L${C + 2.2} ${C - 52}L${C + 3.2} ${C + 16}Z`} fill={needleColor} stroke="#000" strokeWidth="0.5" />
          <path d={`M${C - 3.2} ${C + 16}L${C + 3.2} ${C + 16}L${C + 2.6} ${C + 24}L${C - 2.6} ${C + 24}Z`} fill="#222" />
        </g>
      )}
      {(needleStyle || alti) && <Hub id={id} />}
      <Glass id={id} g={g} />
      <OffFlag id={id} flagRef={flag} x={118} y={centreValue ? 44 : 84} />
      {peaks && (
        <circle cx={C} cy={C} r="12" fill="transparent" style={{ cursor: "pointer" }} onClick={() => (peak.current = { lo: Infinity, hi: -Infinity })}>
          <title>{t("instruments.resetPeaks")}</title>
        </circle>
      )}
    </Svg>
  );
}

// ---------------------------------------------------------------- compass / HSI

function Compass({ g }: { g: GadgetCfg }) {
  const example = useContext(ExampleValues);
  const { t } = useTranslation();
  const id = useId().replace(/:/g, "");
  const card = useRef<SVGGElement>(null);
  const plane = useRef<SVGGElement>(null);
  const hdg = useRef<SVGTextElement>(null);
  const home = useRef<SVGGElement>(null);
  const wp = useRef<SVGGElement>(null);
  const cog = useRef<SVGGElement>(null);
  const wind = useRef<SVGGElement>(null);
  const course = useRef<SVGGElement>(null);
  const cdi = useRef<SVGGElement>(null);
  const flag = useRef<SVGGElement>(null);
  const sm = useRef({ h: NaN, dev: 0 });
  const turnCard = opt(g, "turnCard");
  const hsi = opt(g, "hsi");
  const marks = opt(g, "marks")!;
  const pointer = opt(g, "needle")!;
  const cardinals = opt(g, "cardinals");
  const dot = opt(g, "dot") ?? 10;
  const ds = detailScale(g.look);
  const vs = valueScale(g.look);
  const R = 84;
  useFrame((dt) => {
    const tel = example ? EXAMPLE_T : live.t;
    const ok = !!tel && (example || !isStale(tel, live.at, performance.now()));
    show(flag.current, !ok && !!opt(g, "flag"));
    if (!tel) return;
    const s = sm.current;
    s.h = easeAngle(s.h, tel.heading, dt, 10);
    const h = ((s.h % 360) + 360) % 360;
    // On a turning card everything on it turns by -heading; on a fixed card the aircraft turns.
    const cardRot = turnCard ? -h : 0;
    if (card.current) setAttr(card.current, "transform", `rotate(${r1(cardRot)} ${C} ${C})`);
    if (plane.current) setAttr(plane.current, "transform", `rotate(${r1(turnCard ? 0 : h)} ${C} ${C})`);
    if (hdg.current) setText(hdg.current, String(Math.round(h) % 360).padStart(3, "0"));
    const place = (el: SVGGElement | null, on: boolean, deg: number) => {
      show(el, on);
      // The markers sit on the card, which already turns by the heading: their own bearing only.
      if (el && on) setAttr(el, "transform", `rotate(${r1(deg)} ${C} ${C})`);
    };
    place(home.current, !!opt(g, "home") && tel.has_home && tel.has_position && tel.dist_to_home > 2, bearingTo(tel.lat, tel.lon, tel.home_lat, tel.home_lon));
    place(wp.current, !!opt(g, "wp") && tel.has_nav && !hsi, tel.target_bearing);
    place(cog.current, !!opt(g, "cog") && tel.has_cog && tel.groundspeed > 1, tel.cog);
    place(wind.current, !!opt(g, "wind") && tel.has_wind && tel.wind_speed > 0.3, tel.wind_dir);
    if (hsi) {
      place(course.current, tel.has_nav, tel.target_bearing);
      s.dev = ease(s.dev, deviationDots(rightOfTrack(tel), dot), dt, 6);
      if (cdi.current) setAttr(cdi.current, "transform", `translate(${r1(-s.dev * 13)} 0)`);
    }
  });
  const ticks = Array.from({ length: 72 }, (_, i) => i * 5);
  const LETTER: Record<number, string> = { 0: "N", 90: "E", 180: "S", 270: "W" };
  return (
    <Svg label={t("instruments.kind.compass")}>
      <Defs id={id} face={opt(g, "faceColor")!} />
      <Frame id={id} g={g} />
      <g ref={card}>
        <g stroke={marks}>
          {ticks.map((d) => {
            const major = d % 10 === 0;
            const [x0, y0] = at(C, C, R, d);
            const [x1, y1] = at(C, C, R - (d % 30 === 0 ? 11 : major ? 8 : 4.5), d);
            return <line key={d} x1={x0} y1={y0} x2={x1} y2={y1} strokeWidth={d % 30 === 0 ? 2.2 : major ? 1.3 : 0.9} />;
          })}
        </g>
        {Array.from({ length: 12 }, (_, i) => i * 30).map((d) => {
          const [x, y] = at(C, C, R - 21, d);
          const letter = cardinals ? LETTER[d] : undefined;
          return (
            <text key={d} x={x} y={y} textAnchor="middle" dominantBaseline="central" transform={`rotate(${d} ${x} ${y})`} fontSize={(letter ? 15 : 11.5) * ds} fontWeight={letter ? 800 : 600} fill={letter === "N" ? "var(--primary)" : marks}>
              {letter ?? String(d / 10)}
            </text>
          );
        })}
        {/* Markers on the card (turned to their bearing by the frame loop). */}
        <g ref={home} display="none" data-inst-home>
          <path d={`M${C} ${C - R - 1}l6 5.5v6.5h-12v-6.5z`} fill="#2fbf5b" stroke="#000" strokeWidth="0.8" strokeLinejoin="round">
            <title>{t("instruments.home")}</title>
          </path>
        </g>
        <g ref={wp} display="none" data-inst-wp>
          <path d={`M${C} ${C - R - 1}l5.5 6.5l-5.5 6.5l-5.5-6.5z`} fill="#e040fb" stroke="#000" strokeWidth="0.8">
            <title>{t("instruments.waypoint")}</title>
          </path>
        </g>
        <g ref={cog} display="none">
          <path d={`M${C} ${C - R + 14}l4.5 -8h-9z`} fill="#4dd4d4" stroke="#000" strokeWidth="0.6">
            <title>{t("instruments.cog")}</title>
          </path>
        </g>
        <g ref={wind} display="none">
          <path d={`M${C} ${C - 30}V${C - 58}M${C - 5} ${C - 36}L${C} ${C - 28}L${C + 5} ${C - 36}`} stroke="#5ab0ff" strokeWidth="2.4" fill="none" strokeLinecap="round">
            <title>{t("instruments.wind")}</title>
          </path>
        </g>
        {hsi && (
          <g ref={course} display="none">
            {/* Course arrow with a deviation bar that slides sideways. */}
            <path d={`M${C} ${C - 62}l-6 10h4v16h4v-16h4z`} fill="#e040fb" stroke="#000" strokeWidth="0.6" />
            <rect x={C - 2} y={C + 36} width="4" height="24" fill="#e040fb" stroke="#000" strokeWidth="0.6" />
            {[-2, -1, 1, 2].map((d) => (
              <circle key={d} cx={C + d * 13} cy={C} r="2.8" fill="none" stroke={marks} strokeWidth="1.2" />
            ))}
            <g ref={cdi}>
              <rect x={C - 2} y={C - 34} width="4" height="68" rx="1" fill="#e040fb" stroke="#000" strokeWidth="0.6" />
            </g>
          </g>
        )}
      </g>
      {/* Fixed lubber line and the aircraft. */}
      <path d={`M${C} ${C - R + 2}L${C - 6.5} ${C - R - 8}H${C + 6.5}Z`} fill={pointer} stroke="#000" strokeWidth="0.7" filter={`url(#${id}-drop)`} />
      {[45, 135, 225, 315].map((d) => {
        const [x0, y0] = at(C, C, R + 1, d);
        const [x1, y1] = at(C, C, R + 7, d);
        return <line key={d} x1={x0} y1={y0} x2={x1} y2={y1} stroke={marks} strokeWidth="2" opacity="0.7" />;
      })}
      <g ref={plane} filter={`url(#${id}-drop)`}>
        {hsi || !turnCard ? (
          <path d={`M${C} ${C - 16}l2.2 6v7l11 6v3.5l-11-3v8l4 3v3l-6.2-1.6l-6.2 1.6v-3l4-3v-8l-11 3v-3.5l11-6v-7z`} fill={hsi ? "#f5f5f5" : pointer} stroke="#000" strokeWidth="0.7" strokeLinejoin="round" />
        ) : null}
      </g>
      {!hsi && (
        <g>
          <text ref={hdg} x={C} y={C + 8} textAnchor="middle" fontSize={26 * vs} {...valueLook(g, SANS)} data-inst-value style={{ display: turnCard ? undefined : "none" }}>
            ---
          </text>
          <InstLabel g={g} y={C + 26} fallback={t("instruments.hdg")} size={8.5} />
        </g>
      )}
      {hsi && (
        <g>
          <rect x={C - 17} y={C - R + 12} width="34" height="15" rx="2.5" fill="#050506" stroke={marks} strokeOpacity="0.5" strokeWidth="0.8" />
          <text ref={hdg} x={C} y={C - R + 23.4} textAnchor="middle" fontSize={11 * vs} {...valueLook(g, NUM)} data-inst-value>
            ---
          </text>
        </g>
      )}
      <Glass id={id} g={g} />
      <OffFlag id={id} flagRef={flag} x={118} y={56} />
    </Svg>
  );
}

// ---------------------------------------------------------------- turn coordinator

function Turn({ g }: { g: GadgetCfg }) {
  const example = useContext(ExampleValues);
  const { t } = useTranslation();
  const id = useId().replace(/:/g, "");
  const plane = useRef<SVGGElement>(null);
  const ball = useRef<SVGCircleElement>(null);
  const flag = useRef<SVGGElement>(null);
  const sm = useRef({ r: NaN, b: NaN });
  const marks = opt(g, "marks")!;
  const sym = opt(g, "symbolColor")!;
  const ds = detailScale(g.look);
  // A standard rate turn tilts the aircraft to the L / R marks, 20° below level.
  const MARK = 20;
  useFrame((dt) => {
    const tel = example ? EXAMPLE_T : live.t;
    const ok = !!tel && (example || !isStale(tel, live.at, performance.now()));
    show(flag.current, !ok && !!opt(g, "flag"));
    if (!tel) return;
    const s = sm.current;
    s.r = ease(s.r, Math.max(-2, Math.min(2, turnRate(tel) / STANDARD_RATE)) * MARK, dt, 6);
    s.b = ease(s.b, slipBall(tel), dt, 5);
    if (plane.current) setAttr(plane.current, "transform", `rotate(${r1(s.r)} ${C} ${C - 4})`);
    if (ball.current) setAttr(ball.current, "cx", String(r1(C + s.b * 30)));
  });
  return (
    <Svg label={t("instruments.kind.turn")}>
      <Defs id={id} face={opt(g, "faceColor")!} />
      <Frame id={id} g={g} />
      {/* Level and standard-rate marks on both sides. */}
      {[-90, 90, -90 - MARK, 90 + MARK].map((a) => {
        const [x0, y0] = at(C, C - 4, 70, a);
        const [x1, y1] = at(C, C - 4, 84, a);
        return <line key={a} x1={x0} y1={y0} x2={x1} y2={y1} stroke={marks} strokeWidth="3.2" />;
      })}
      {(["L", "R"] as const).map((s) => {
        const [x, y] = at(C, C - 4, 64, s === "L" ? -90 - MARK - 8 : 90 + MARK + 8);
        return (
          <text key={s} x={x} y={y + 5} textAnchor="middle" fontSize={14 * ds} fontWeight="800" fill={marks}>
            {s}
          </text>
        );
      })}
      <text x={C} y={46} textAnchor="middle" fontSize={7.5 * ds} fill={marks} opacity="0.8" fontWeight="600" letterSpacing="0.1em">
        {t("instruments.twoMin")}
      </text>
      <InstLabel g={g} y={170} fallback={t("instruments.turnLabel")} size={7.5} />
      <text x={C} y={181} textAnchor="middle" fontSize={5.5 * ds} fill={marks} opacity="0.55" letterSpacing="0.08em">
        {t("instruments.noPitch")}
      </text>
      {/* Inclinometer. */}
      {opt(g, "slip") && (
        <g>
          <path d={`M${C - 42} 128Q${C} 150 ${C + 42} 128`} fill="none" stroke="#050506" strokeWidth="15" strokeLinecap="round" />
          <path d={`M${C - 42} 128Q${C} 150 ${C + 42} 128`} fill="none" stroke={marks} strokeOpacity="0.25" strokeWidth="15.5" strokeLinecap="round" style={{ mixBlendMode: "screen" }} />
          <line x1={C - 8} y1={131} x2={C - 8} y2={146} stroke={marks} strokeWidth="1.2" />
          <line x1={C + 8} y1={131} x2={C + 8} y2={146} stroke={marks} strokeWidth="1.2" />
          <circle ref={ball} cx={C} cy={138} r="6" fill="#0c0c0c" stroke="#555" strokeWidth="0.8" />
        </g>
      )}
      {/* The aircraft from behind. */}
      <g ref={plane} filter={`url(#${id}-drop)`}>
        <path d={`M${C - 62} ${C - 6}H${C - 9}a9 9 0 0 1 18 0H${C + 62}v4H${C + 8}a8 8 0 0 1 -16 0H${C - 62}z`} fill={sym} stroke="#000" strokeWidth="0.7" />
        <circle cx={C} cy={C - 4} r="6.5" fill={sym} stroke="#000" strokeWidth="0.7" />
        <path d={`M${C - 1.6} ${C - 10}V${C - 22}h3.2V${C - 10}z`} fill={sym} stroke="#000" strokeWidth="0.6" />
        <path d={`M${C - 14} ${C - 16}h28v2.4h-28z`} fill={sym} stroke="#000" strokeWidth="0.6" />
      </g>
      <Glass id={id} g={g} />
      <OffFlag id={id} flagRef={flag} x={118} y={52} />
    </Svg>
  );
}

// ---------------------------------------------------------------- clock

function Clock({ g }: { g: GadgetCfg }) {
  const example = useContext(ExampleValues);
  const { t } = useTranslation();
  const id = useId().replace(/:/g, "");
  const hh = useRef<SVGGElement>(null);
  const mm = useRef<SVGGElement>(null);
  const ss = useRef<SVGGElement>(null);
  const timer = useRef<SVGTextElement>(null);
  const marks = opt(g, "marks")!;
  const needle = opt(g, "needle")!;
  const utc = opt(g, "utc");
  const ds = detailScale(g.look);
  const vs = valueScale(g.look);
  useFrame((_dt, now) => {
    const d = new Date();
    const h = utc ? d.getUTCHours() : d.getHours();
    const m = utc ? d.getUTCMinutes() : d.getMinutes();
    const s = d.getSeconds() + d.getMilliseconds() / 1000;
    if (hh.current) setAttr(hh.current, "transform", `rotate(${r1(((h % 12) + m / 60) * 30)} ${C} ${C})`);
    if (mm.current) setAttr(mm.current, "transform", `rotate(${r1((m + s / 60) * 6)} ${C} ${C})`);
    if (ss.current) setAttr(ss.current, "transform", `rotate(${r1(Math.floor(s) * 6)} ${C} ${C})`);
    // Every vehicle's arming is followed from the fleet list (lib/fleet.ts), drawn or not.
    if (timer.current) setText(timer.current, fmtTimer(example ? EXAMPLE_ARMED_S : armTime(live.t?.sysid, now)));
  });
  return (
    <Svg label={t("instruments.kind.clock")}>
      <Defs id={id} face={opt(g, "faceColor")!} />
      <Frame id={id} g={g} />
      <g stroke={marks}>
        {Array.from({ length: 60 }, (_, i) => i).map((i) => {
          const [x0, y0] = at(C, C, 86, i * 6);
          const [x1, y1] = at(C, C, i % 5 ? 81 : 75, i * 6);
          return <line key={i} x1={x0} y1={y0} x2={x1} y2={y1} strokeWidth={i % 5 ? 1 : 2.6} />;
        })}
      </g>
      {Array.from({ length: 12 }, (_, i) => i + 1).map((n) => {
        const [x, y] = at(C, C, 63, n * 30);
        return (
          <text key={n} x={x} y={y} textAnchor="middle" dominantBaseline="central" fontSize={(n % 3 ? 11 : 14) * ds} fontWeight={n % 3 ? 500 : 700} fill={marks}>
            {n}
          </text>
        );
      })}
      <text x={C} y={68} textAnchor="middle" fontSize={7.5 * ds} fontWeight="700" letterSpacing="0.12em" fill={marks} opacity="0.75">
        {utc ? "UTC" : t("instruments.local")}
      </text>
      {opt(g, "timer") && (
        <g>
          <InstLabel g={g} y={124} fallback={t("instruments.flightTime")} size={6.5} />
          <rect x={C - 25} y={128} width="50" height="17" rx="3" fill="#050506" stroke={marks} strokeOpacity="0.45" strokeWidth="0.8" />
          <text ref={timer} x={C} y={140.5} textAnchor="middle" fontSize={11 * vs} {...valueLook(g, NUM)} data-inst-value>
            --:--
          </text>
        </g>
      )}
      <g ref={hh} filter={`url(#${id}-drop)`}>
        <path d={`M${C - 3.5} ${C + 10}L${C - 3} ${C - 36}L${C} ${C - 44}L${C + 3} ${C - 36}L${C + 3.5} ${C + 10}Z`} fill={marks} stroke="#000" strokeWidth="0.6" />
      </g>
      <g ref={mm} filter={`url(#${id}-drop)`}>
        <path d={`M${C - 2.6} ${C + 12}L${C - 2} ${C - 62}L${C} ${C - 72}L${C + 2} ${C - 62}L${C + 2.6} ${C + 12}Z`} fill={marks} stroke="#000" strokeWidth="0.6" />
      </g>
      {opt(g, "seconds") && (
        <g ref={ss}>
          <path d={`M${C - 0.8} ${C + 18}V${C - 78}h1.6V${C + 18}z`} fill={needle === "#f5f5f5" ? "var(--primary)" : needle} />
        </g>
      )}
      <Hub id={id} r={5} />
      <Glass id={id} g={g} />
    </Svg>
  );
}

// ---------------------------------------------------------------- menu

function InstMenu({ g, at: pos, actions, onSettings, onClose, returnFocus }: { g: GadgetCfg; at: InstMenuAt; actions: GadgetActions; onSettings: () => void; onClose: () => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  const run = (f: () => void) => () => {
    onClose();
    f();
  };
  return (
    <MenuBox at={pos} label={t(`instruments.kind.${g.kind}`)} onClose={onClose} returnFocus={returnFocus}>
      <Item icon={Settings2} onClick={run(onSettings)}>
        {t("instruments.settings")}
      </Item>
      {g.kind === "gauge" && (
        <Item icon={ListTree} onClick={run(actions.changeValue)}>
          {t("gadget.changeValue")}
        </Item>
      )}
      <Item icon={Palette} onClick={run(actions.appearance)}>
        {t("gadgetLook.open")}
      </Item>
      <Sep />
      <Item icon={Copy} onClick={run(actions.duplicate)}>
        {t("gadget.duplicate")}
      </Item>
      {actions.group && (
        <Item icon={Boxes} onClick={run(actions.group)}>
          {t("gadgetGroup.groupButton")}
        </Item>
      )}
      <MoveItems moves={actions.moves} run={run} />
      {g.kind === "gauge" && (
        <Item icon={RotateCcw} disabled={!g.inst} onClick={run(() => actions.resetInst?.())}>
          {t("instruments.reset")}
        </Item>
      )}
      <Item icon={g.locked ? LockOpen : Lock} onClick={run(actions.toggleLock)}>
        {g.locked ? t("gadget.unlock") : t("gadget.lock")}
      </Item>
      <Sep />
      <Item icon={Trash2} danger onClick={run(actions.remove)}>
        {t("gadget.remove")}
        <span className="kbd ms-auto">Del</span>
      </Item>
    </MenuBox>
  );
}

