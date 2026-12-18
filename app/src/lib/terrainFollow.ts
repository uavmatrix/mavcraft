// Terrain following from elevation data, for any autopilot: the survey's
// waypoints are written relative to home, each one raised or lowered by how
// much higher the ground under it is than the ground at home, and extra
// waypoints go in along every leg wherever the ground bends more than the
// tolerance. PX4 has no terrain frame in missions, and ArduPilot's own
// terrain following needs terrain data on the vehicle; this needs neither.
//
// Heights come from the same elevation source at home and along the route,
// so an offset between that model and GPS altitude cancels out. Every point
// must have elevation data: a missing one refuses the whole plan rather than
// guess a height.
import type { MissionItem } from "./core";
import { CMD, FRAME_RELATIVE, isNavWithPosition, renumber } from "./mission";

export interface LatLon {
  lat: number;
  lon: number;
}

export type Elevation = (lat: number, lon: number) => Promise<number | null>;

export interface FollowOptions {
  /** How far the flown line may stray from the wanted height, m. */
  tolerance: number;
  /** Ground read every this many metres along a leg. */
  step: number;
}

export interface FollowResult {
  items: MissionItem[];
  /** Waypoints added along the legs. */
  added: number;
  /** Ground under the route against the ground at home, m: lowest and highest. */
  groundMin: number;
  groundMax: number;
  /** Ground at home above sea level (from the elevation source), m. */
  homeGround: number;
}

export class FollowError extends Error {
  /** tooLong: the flight with the climbs and descents over the ground, minutes. */
  public minutes?: number;
  constructor(public reason: "noHome" | "noData" | "tooLong", public at?: LatLon) {
    super(reason);
  }
}

/** Seconds spent climbing and descending between the relative waypoints of `rows`, from `z0`. */
export function verticalTime(rows: MissionItem[], z0: number, climb: number, sink: number): number {
  let t = 0;
  let z = z0;
  for (const it of rows) {
    if (!isWp(it)) continue;
    const dz = it.z - z;
    t += dz > 0 ? dz / Math.max(0.2, climb) : -dz / Math.max(0.2, sink);
    z = it.z;
  }
  return t;
}

const R = 6371000;
function dist(a: LatLon, b: LatLon): number {
  const k = Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  return Math.hypot(((b.lat - a.lat) * Math.PI * R) / 180, ((b.lon - a.lon) * Math.PI * R * k) / 180);
}

/** Indices of the points (endpoints included) needed so straight lines between them stay within `tol` of z. */
export function simplify(d: number[], z: number[], tol: number): number[] {
  const keep = new Set<number>([0, d.length - 1]);
  const stack: [number, number][] = [[0, d.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    let worst = -1;
    let err = tol;
    for (let k = i + 1; k < j; k++) {
      const t = d[j] - d[i] > 0 ? (d[k] - d[i]) / (d[j] - d[i]) : 0;
      const e = Math.abs(z[k] - (z[i] + t * (z[j] - z[i])));
      if (e > err) {
        err = e;
        worst = k;
      }
    }
    if (worst > 0) {
      keep.add(worst);
      stack.push([i, worst], [worst, j]);
    }
  }
  return [...keep].sort((a, b) => a - b);
}

/** Read many elevations, a few at a time. */
async function heights(pts: LatLon[], elev: Elevation): Promise<(number | null)[]> {
  const out: (number | null)[] = new Array(pts.length).fill(null);
  const BATCH = 64;
  for (let i = 0; i < pts.length; i += BATCH) {
    const part = await Promise.all(pts.slice(i, i + BATCH).map((p) => elev(p.lat, p.lon).catch(() => null)));
    part.forEach((h, k) => (out[i + k] = h));
  }
  return out;
}

const isWp = (it: MissionItem) => it.command === CMD.NAV_WAYPOINT && it.frame === FRAME_RELATIVE;

/**
 * Terrain following for the waypoints in `items[from..to)`. Each waypoint's
 * altitude is taken as the height it should keep above the ground; `start`
 * is where the vehicle is before the first of them (it flies that leg too,
 * after a waypoint over `start` at the right height, so whatever height it
 * had there the leg is flown as checked).
 * Returns the whole mission, renumbered, with the block's rows replaced.
 */
export async function followTerrain(
  mission: MissionItem[],
  block: { start: number; count: number },
  start: LatLon | null,
  home: LatLon | null,
  elev: Elevation,
  opt: FollowOptions,
): Promise<FollowResult & { count: number }> {
  if (!home) throw new FollowError("noHome");
  const rows = mission.slice(block.start, block.start + block.count);
  const step = Math.max(2, opt.step);
  const tol = Math.max(0.5, opt.tolerance);
  // Legs: from the previous position to each waypoint, with the heights above ground at both ends.
  interface Leg {
    row: number;
    from: LatLon;
    to: LatLon;
    agl0: number;
    agl1: number;
    n: number;
    /** The way home before the return: waypoints go in before `row` (the RTL, or the end of the block), `tpl` is copied for them. */
    home?: { tpl: number };
  }
  const legs: Leg[] = [];
  let pos = start;
  let prevAgl: number | null = null;
  rows.forEach((it, i) => {
    if (!isWp(it)) return;
    const to = { lat: it.x, lon: it.y };
    const agl1 = it.z;
    const from = pos ?? to;
    const len = dist(from, to);
    legs.push({ row: i, from, to, agl0: prevAgl ?? agl1, agl1, n: Math.max(1, Math.ceil(len / step)) });
    pos = to;
    prevAgl = agl1;
  });
  // A return to launch after the survey flies straight home at whatever height it has: profile that leg too and
  // end over home at the survey height, so RTL only has to come down.
  const rtlIn = rows.findIndex((it) => it.command === CMD.NAV_RETURN_TO_LAUNCH);
  const lastWp = legs.length ? legs[legs.length - 1].row : -1;
  // An RTL after the block counts when only commands without a position come between (a servo, a camera command).
  const nextNav = mission.slice(block.start + block.count).find((it) => it.command === CMD.NAV_RETURN_TO_LAUNCH || isNavWithPosition(it) || it.command === CMD.NAV_LAND);
  const rtlRow = rtlIn > lastWp ? rtlIn : rtlIn < 0 && nextNav?.command === CMD.NAV_RETURN_TO_LAUNCH ? rows.length : -1;
  if (rtlRow >= 0 && pos && prevAgl !== null && lastWp >= 0 && dist(pos, home) > 1) {
    const len = dist(pos, home);
    legs.push({ row: rtlRow, from: pos, to: home, agl0: prevAgl, agl1: prevAgl, n: Math.max(1, Math.ceil(len / step)), home: { tpl: lastWp } });
  }
  // Keep the number of reads sane on huge surveys: widen the step instead.
  const total = legs.reduce((a, l) => a + l.n + 1, 0);
  const widen = total > 40000 ? total / 40000 : 1;
  const samples: LatLon[] = [home];
  const at: { leg: number; pts: LatLon[]; d: number[] }[] = legs.map((l, li) => {
    const n = Math.max(1, Math.ceil(l.n / widen));
    const pts: LatLon[] = [];
    const d: number[] = [];
    const len = dist(l.from, l.to);
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      pts.push({ lat: l.from.lat + (l.to.lat - l.from.lat) * t, lon: l.from.lon + (l.to.lon - l.from.lon) * t });
      d.push(len * t);
    }
    samples.push(...pts);
    return { leg: li, pts, d };
  });
  const h = await heights(samples, elev);
  const homeGround = h[0];
  if (homeGround === null) throw new FollowError("noData", home);
  let idx = 1;
  let gMin = Infinity;
  let gMax = -Infinity;
  const insertBefore = new Map<number, MissionItem[]>();
  const newZ = new Map<number, number>();
  for (const a of at) {
    const l = legs[a.leg];
    const g = h.slice(idx, idx + a.pts.length);
    idx += a.pts.length;
    const bad = g.findIndex((x) => x === null);
    if (bad >= 0) throw new FollowError("noData", a.pts[bad]);
    const gg = g as number[];
    for (const x of gg) {
      gMin = Math.min(gMin, x - homeGround);
      gMax = Math.max(gMax, x - homeGround);
    }
    const n = a.pts.length - 1;
    const z = gg.map((x, k) => l.agl0 + ((l.agl1 - l.agl0) * k) / Math.max(1, n) + x - homeGround);
    const keep = simplify(a.d, z, tol);
    const extra: MissionItem[] = keep
      .filter((k) => k > 0 && k < n)
      .map((k) => ({ ...rows[l.row], x: a.pts[k].lat, y: a.pts[k].lon, z: +z[k].toFixed(2), param1: 0, param2: 0, param3: 0, param4: 0 }));
    // The first leg starts wherever the vehicle was (a takeoff height, the previous waypoint's height), which
    // need not be this height over the ground there: climb or sink to it on the spot before leaving.
    if (a.leg === 0 && start && a.d[n] > 1 && !l.home) extra.unshift({ ...rows[l.row], x: start.lat, y: start.lon, z: +z[0].toFixed(2), param1: 0, param2: 0, param3: 0, param4: 0 });
    if (l.home) {
      const tpl = rows[l.home.tpl];
      const wp = (k: number) => ({ ...tpl, x: a.pts[k].lat, y: a.pts[k].lon, z: +z[k].toFixed(2), param1: 0, param2: 0, param3: 0, param4: 0 });
      insertBefore.set(l.row, [...keep.filter((k) => k > 0 && k < n).map(wp), wp(n)]);
      continue;
    }
    if (extra.length) insertBefore.set(l.row, extra);
    newZ.set(l.row, +z[n].toFixed(2));
  }
  const out: MissionItem[] = [];
  let added = 0;
  rows.forEach((it, i) => {
    const ex = insertBefore.get(i);
    if (ex) {
      out.push(...ex);
      added += ex.length;
    }
    out.push(newZ.has(i) ? { ...it, z: newZ.get(i)! } : it);
  });
  const tail = insertBefore.get(rows.length);
  if (tail) {
    out.push(...tail);
    added += tail.length;
  }
  const items = renumber([...mission.slice(0, block.start), ...out, ...mission.slice(block.start + block.count)]);
  return { items, added, count: out.length, groundMin: isFinite(gMin) ? gMin : 0, groundMax: isFinite(gMax) ? gMax : 0, homeGround };
}
