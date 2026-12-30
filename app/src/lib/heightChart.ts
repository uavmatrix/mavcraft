// The Plan view's height profile as shapes: where everything goes for a given
// size, so the component only draws. Pure functions (tested).
import type { Profile, ProfileFrame } from "./terrainProfile";
import { inFrame } from "./terrainProfile";
import { lowSamples, obstacles } from "./clearance";
import { isUnder } from "./routePieces";

export interface Pad {
  l: number;
  r: number;
  t: number;
  b: number;
}

/** A nice round step near `raw`: 1, 2 or 5 times a power of ten. */
export function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-6)));
  const n = raw / p;
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * p;
}

/** Round values from `lo` to `hi`, about `count` of them. `unit`: metres in one shown unit, so feet get round feet. */
export function ticksFor(lo: number, hi: number, count: number, unit = 1): number[] {
  const step = niceStep((hi - lo) / unit / Math.max(1, count));
  const out: number[] = [];
  for (let v = Math.ceil(lo / unit / step) * step; v <= hi / unit + 1e-9; v += step) out.push(v * unit);
  return out;
}

export interface Mark {
  seq: number;
  x: number;
  /** Null when its height isn't known. */
  y: number | null;
  /** Shown as a small dot: its neighbours are too close for a numbered disc. */
  small: boolean;
}

export interface Chart {
  sx: (d: number) => number;
  /** From a value in the shown frame. */
  sy: (v: number) => number;
  /** Metres per pixel, up and down. */
  mPerPx: number;
  lo: number;
  hi: number;
  /** The ground as a filled shape, and its top edge. */
  ground: string;
  /** Buildings standing on it. */
  buildings: string;
  /** Between the route and the ground. */
  curtain: string;
  /** The least height allowed over the ground. */
  floor: string;
  route: string;
  /** Too low, and into the ground: line and the shape under it. */
  low: { line: string; area: string; hits: boolean }[];
  marks: Mark[];
}

type Pt = [number, number];
const path = (pts: Pt[]) => (pts.length ? `M${pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join("L")}` : "");

/** Runs of neighbouring samples where `at` gives a point. */
function runs(n: number, at: (i: number) => Pt | null): Pt[][] {
  const out: Pt[][] = [];
  let run: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const p = at(i);
    if (p) run.push(p);
    else if (run.length) {
      out.push(run);
      run = [];
    }
  }
  if (run.length) out.push(run);
  return out;
}

export function heightChart(p: Profile, o: { w: number; h: number; pad: Pad; frame: ProfileFrame; minClearance: number; tops: (number | null)[] | null; markW: number; /** Room kept free under the lowest height, px (the buttons of what the drone does). */ lane?: number; range?: { lo: number; hi: number } }): Chart | null {
  if (p.total <= 0) return null;
  const { ground: g, planned: a } = inFrame(p, o.frame);
  const top = p.ground.map((x, i) => {
    const b = o.tops?.[i] ?? null;
    return b === null || x === null || g[i] === null || b <= x + 0.5 ? null : g[i]! + (b - x);
  });
  const all = [...g, ...a, ...top].filter((x): x is number => x !== null);
  if (!all.length) return null;
  // While a point is dragged the scale only grows, so the point stays under the pointer.
  const [min, max] = [Math.min(...all), Math.max(...all)];
  const span = Math.max(20, max - min);
  const [lo, hi] = o.range ? [Math.min(min, o.range.lo), Math.max(max, o.range.hi)] : [min - span * 0.1, max + span * 0.08];
  const lane = o.lane ?? 0;
  const [iw, ih] = [o.w - o.pad.l - o.pad.r, o.h - o.pad.t - o.pad.b - lane];
  const sx = (d: number) => o.pad.l + (d / p.total) * iw;
  const sy = (v: number) => o.pad.t + (1 - (v - lo) / (hi - lo)) * ih;
  const s = p.samples;
  const base = sy(lo) + lane;
  const pt = (v: (number | null)[], dv = 0) => (i: number): Pt | null => (v[i] === null ? null : [sx(s[i].d), sy(v[i]! + dv)]);

  const ground = runs(s.length, pt(g)).filter((r) => r.length > 1).map((r) => `${path(r)}L${r[r.length - 1][0].toFixed(1)},${base}L${r[0][0].toFixed(1)},${base}Z`).join("");
  const route = runs(s.length, pt(a)).map(path).join("");
  const floor = o.minClearance > 0 && !p.surface ? runs(s.length, pt(g.map((x, i) => (x === null ? null : (top[i] ?? x))), o.minClearance)).map(path).join("") : "";
  /** The shape between the route and the ground over samples from..to; `inside`: also where the ground is over the route. */
  const between = (from: number, to: number, inside = false) => {
    const idx = Array.from({ length: to - from + 1 }, (_, k) => from + k).filter((i) => a[i] !== null && g[i] !== null);
    if (idx.length < 2) return "";
    return `${path([...idx.map((i) => pt(a)(i)!), ...idx.reverse().map((i) => [sx(s[i].d), sy(inside ? g[i]! : Math.min(g[i]!, a[i]!))] as Pt)])}Z`;
  };
  let buildings = "";
  const half = Math.max(1, iw / 600);
  top.forEach((b, i) => {
    if (b === null) return;
    const x = sx(s[i].d);
    buildings += `M${(x - half).toFixed(1)},${sy(g[i]!).toFixed(1)}V${sy(b).toFixed(1)}H${(x + half).toFixed(1)}V${sy(g[i]!).toFixed(1)}Z`;
  });

  const { h } = obstacles(p, o.tops);
  const counts = lowSamples(p, o.tops, o.minClearance);
  // A landing or the climb out that runs through the ground is red here too, as on the map.
  const isLow = counts.map((x, i) => x || isUnder(p, h, counts, i));
  const low: Chart["low"] = [];
  for (let i = 0; i < s.length; i++) {
    if (!isLow[i]) continue;
    let end = i;
    while (isLow[end + 1]) end++;
    const [from, to] = [Math.max(0, i - 1), Math.min(s.length - 1, end + 1)];
    let hits = false;
    for (let k = i; k <= end; k++) if (isUnder(p, h, counts, k)) hits = true;
    const line = runs(to - from + 1, (k) => pt(a)(from + k)).map(path).join("");
    low.push({ line, area: between(from, to, true), hits });
    i = end;
  }

  const marks: Mark[] = [];
  // The last sample of the leg into each point: where the point itself is.
  const lastOf = new Map<number, number>();
  s.forEach((x, j) => lastOf.set(x.to, j));
  let lastX = -Infinity;
  p.vertices.forEach((v, k) => {
    if (v.seq === 0) return;
    const i = lastOf.get(k) ?? -1;
    const x = sx(v.d);
    const small = x - lastX < o.markW;
    if (!small) lastX = x;
    marks.push({ seq: v.seq, x, y: i < 0 || a[i] === null ? null : sy(a[i]!), small });
  });
  return { sx, sy, mPerPx: (hi - lo) / ih, lo, hi, ground, buildings, curtain: between(0, s.length - 1), floor, route, low, marks };
}
