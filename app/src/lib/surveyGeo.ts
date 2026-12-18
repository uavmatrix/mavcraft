// Plane geometry for the pro survey patterns, in a local frame (metres, x
// east, y north): keeping lanes and rings out of no-fly zones with a margin,
// routing the transits between passes around those zones, insetting a
// polygon for spiral and perimeter rings, and grouping lane pieces into cells
// so a shape with holes or bays is flown one part at a time.
//
// No-fly zones are kept exactly: a point is "blocked" when it lies inside a
// zone or closer than the margin to its outline. For a straight segment the
// blocked stretches are found in closed form (a line against each edge's
// capsule and against the polygon itself), so nothing depends on sampling.

export interface XY {
  x: number;
  y: number;
}

const EPS = 1e-9;

export function signedArea(p: XY[]): number {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const j = (i + 1) % p.length;
    a += p[i].x * p[j].y - p[j].x * p[i].y;
  }
  return a / 2;
}

export function pointInPolygon(pt: XY, poly: XY[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > pt.y !== b.y > pt.y && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Distance from `p` to segment ab. */
export function distToSegment(p: XY, a: XY, b: XY): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 < EPS ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function distToPolygon(p: XY, poly: XY[]): number {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) d = Math.min(d, distToSegment(p, poly[i], poly[(i + 1) % poly.length]));
  return d;
}

/** Inside a zone, or nearer than `margin` to its outline. */
export function blockedAt(p: XY, zones: XY[][], margin: number): boolean {
  return zones.some((z) => z.length >= 3 && (pointInPolygon(p, z) || distToPolygon(p, z) < margin));
}

type Interval = [number, number];

/** Parameters t where a + t(b-a) lies within `r` of point c (on the infinite line). */
function lineDisc(a: XY, d: XY, c: XY, r: number): Interval | null {
  const fx = a.x - c.x;
  const fy = a.y - c.y;
  const A = d.x * d.x + d.y * d.y;
  if (A < EPS) return fx * fx + fy * fy < r * r ? [-Infinity, Infinity] : null;
  const B = 2 * (fx * d.x + fy * d.y);
  const C = fx * fx + fy * fy - r * r;
  const disc = B * B - 4 * A * C;
  if (disc <= 0) return null;
  const s = Math.sqrt(disc);
  return [(-B - s) / (2 * A), (-B + s) / (2 * A)];
}

/** Parameters t where the line lies inside the convex polygon `poly` (Cyrus-Beck). */
function lineConvex(a: XY, d: XY, poly: XY[]): Interval | null {
  // Orientation-free: use the polygon's own winding for the inward test.
  const ccw = signedArea(poly) > 0;
  let lo = -Infinity;
  let hi = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i];
    const q = poly[(i + 1) % poly.length];
    // Inward normal.
    let nx = -(q.y - p.y);
    let ny = q.x - p.x;
    if (!ccw) {
      nx = -nx;
      ny = -ny;
    }
    const num = nx * (a.x - p.x) + ny * (a.y - p.y);
    const den = nx * d.x + ny * d.y;
    if (Math.abs(den) < EPS) {
      if (num < 0) return null;
      continue;
    }
    const t = -num / den;
    if (den > 0) lo = Math.max(lo, t);
    else hi = Math.min(hi, t);
    if (lo > hi) return null;
  }
  return [lo, hi];
}

/** Blocked stretches of segment ab (t in 0..1), merged and sorted. */
export function blockedIntervals(a: XY, b: XY, zones: XY[][], margin: number): Interval[] {
  const d = { x: b.x - a.x, y: b.y - a.y };
  const out: Interval[] = [];
  for (const z of zones) {
    if (z.length < 3) continue;
    // Inside the polygon: crossings with its edges, paired even-odd. An edge crosses the line when its ends lie on
    // different sides, a point on the line counting as one side (half-open), so a corner that only touches the
    // line counts twice or not at all and never shifts the pairing.
    const ts: number[] = [];
    const side = (p: XY) => d.x * (p.y - a.y) - d.y * (p.x - a.x) > 0;
    for (let i = 0; i < z.length; i++) {
      const p = z[i];
      const q = z[(i + 1) % z.length];
      if (side(p) === side(q)) continue;
      const e = { x: q.x - p.x, y: q.y - p.y };
      const den = d.x * e.y - d.y * e.x;
      if (Math.abs(den) < EPS) continue;
      ts.push(((p.x - a.x) * e.y - (p.y - a.y) * e.x) / den);
    }
    ts.sort((x, y) => x - y);
    for (let i = 0; i + 1 < ts.length; i += 2) out.push([ts[i], ts[i + 1]]);
    if (margin > 0) {
      for (let i = 0; i < z.length; i++) {
        const p = z[i];
        const q = z[(i + 1) % z.length];
        const c1 = lineDisc(a, d, p, margin);
        if (c1) out.push(c1);
        const ex = q.x - p.x;
        const ey = q.y - p.y;
        const el = Math.hypot(ex, ey);
        if (el < EPS) continue;
        const nx = (-ey / el) * margin;
        const ny = (ex / el) * margin;
        const rect = [
          { x: p.x + nx, y: p.y + ny },
          { x: q.x + nx, y: q.y + ny },
          { x: q.x - nx, y: q.y - ny },
          { x: p.x - nx, y: p.y - ny },
        ];
        const r = lineConvex(a, d, rect);
        if (r) out.push(r);
      }
    }
  }
  const clipped = out.map(([s, e]) => [Math.max(0, s), Math.min(1, e)] as Interval).filter(([s, e]) => e > s);
  clipped.sort((x, y) => x[0] - y[0]);
  const merged: Interval[] = [];
  for (const iv of clipped) {
    const last = merged[merged.length - 1];
    if (last && iv[0] <= last[1] + 1e-9) last[1] = Math.max(last[1], iv[1]);
    else merged.push([iv[0], iv[1]]);
  }
  return merged;
}

/** The parts of segment ab that are clear of the zones, as [t0, t1] pairs, each at least `minLen` m long. */
export function clearParts(a: XY, b: XY, zones: XY[][], margin: number, minLen = 0.5): Interval[] {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const blocked = blockedIntervals(a, b, zones, margin);
  const out: Interval[] = [];
  let t = 0;
  for (const [s, e] of blocked) {
    if (s > t) out.push([t, s]);
    t = Math.max(t, e);
  }
  if (t < 1) out.push([t, 1]);
  return out.filter(([s, e]) => (e - s) * len >= minLen);
}

const lerp = (a: XY, b: XY, t: number): XY => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** Split a polyline into the pieces that stay clear of the zones. */
export function clipPolyline(pts: XY[], zones: XY[][], margin: number, minLen = 0.5): XY[][] {
  if (!zones.length) return pts.length >= 2 ? [pts] : [];
  const out: XY[][] = [];
  let cur: XY[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const parts = clearParts(a, b, zones, margin, 0.01);
    if (!parts.length) {
      if (cur.length >= 2) out.push(cur);
      cur = [];
      continue;
    }
    parts.forEach(([s, e], k) => {
      const p0 = lerp(a, b, s);
      const p1 = lerp(a, b, e);
      const joins = k === 0 && s < 1e-6 && cur.length > 0;
      if (!joins) {
        if (cur.length >= 2) out.push(cur);
        cur = [p0];
      }
      cur.push(p1);
      if (e < 1 - 1e-6) {
        out.push(cur);
        cur = [];
      }
    });
  }
  if (cur.length >= 2) out.push(cur);
  // Drop crumbs.
  return out.filter((l) => polyLen(l) >= minLen);
}

export function polyLen(pts: XY[]): number {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return d;
}

// ------------------------------------------------------------------ routing around zones

function convexHull(pts: XY[]): XY[] {
  const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length < 3) return p;
  const cross = (o: XY, a: XY, b: XY) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: XY[] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper: XY[] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper); // counter-clockwise
}

/**
 * Corner points to steer around each zone: a small arc outside every corner
 * of its convex hull, a bit further out than the margin, so straight legs
 * between neighbouring points stay clear.
 */
export function detourNodes(zones: XY[][], margin: number): XY[] {
  const r = Math.max(margin, 1) * 1.35;
  const out: XY[] = [];
  for (const z of zones) {
    if (z.length < 3) continue;
    const h = convexHull(z);
    const n = h.length;
    for (let i = 0; i < n; i++) {
      const prev = h[(i - 1 + n) % n];
      const p = h[i];
      const next = h[(i + 1) % n];
      // Outward normals of the edges before and after (hull is CCW: outward is to the right).
      const a0 = Math.atan2(-(p.x - prev.x), p.y - prev.y);
      let a1 = Math.atan2(-(next.x - p.x), next.y - p.y);
      while (a1 < a0) a1 += 2 * Math.PI;
      const steps = Math.max(1, Math.ceil((a1 - a0) / (Math.PI / 6)));
      for (let k = 0; k <= steps; k++) {
        const a = a0 + ((a1 - a0) * k) / steps;
        out.push({ x: p.x + r * Math.cos(a), y: p.y + r * Math.sin(a) });
      }
    }
  }
  return out;
}

/**
 * The shortest way from `a` to `b` that stays clear of the zones, as the
 * corner points in between ([] when the straight line is clear). Null when
 * there is none, also when `a` or `b` itself is inside a zone or its margin:
 * such a plan is refused, never flown through the zone.
 */
export function routeAround(a: XY, b: XY, zones: XY[][], margin: number, nodes?: XY[]): XY[] | null {
  if (!zones.length) return [];
  const live = zones.filter((z) => z.length >= 3);
  // Lane ends sit exactly on the margin: allow only rounding there, never a shorter keep-away distance.
  const m = Math.max(0, margin - 0.01);
  if (blockedAt(a, live, m) || blockedAt(b, live, m)) return null;
  const clear = (p: XY, q: XY) => blockedIntervals(p, q, live, m).length === 0;
  if (clear(a, b)) return [];
  const pts = [a, b, ...(nodes ?? detourNodes(live, margin)).filter((p) => !blockedAt(p, live, m))];
  const n = pts.length;
  // Dijkstra over the visibility graph, edges checked as they are reached.
  const dist = new Array<number>(n).fill(Infinity);
  const prev = new Array<number>(n).fill(-1);
  const done = new Array<boolean>(n).fill(false);
  dist[0] = 0;
  for (;;) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!done[i] && dist[i] < Infinity && (u < 0 || dist[i] < dist[u])) u = i;
    if (u < 0) return null;
    if (u === 1) break;
    done[u] = true;
    for (let v = 0; v < n; v++) {
      if (done[v] || v === u) continue;
      const w = dist[u] + Math.hypot(pts[v].x - pts[u].x, pts[v].y - pts[u].y);
      if (w >= dist[v]) continue;
      if (!clear(pts[u], pts[v])) continue;
      dist[v] = w;
      prev[v] = u;
    }
  }
  const path: XY[] = [];
  for (let v = prev[1]; v > 0; v = prev[v]) path.unshift(pts[v]);
  return path;
}

// ------------------------------------------------------------------ insetting

function lineIntersect(p: XY, d: XY, q: XY, e: XY): XY | null {
  const den = d.x * e.y - d.y * e.x;
  if (Math.abs(den) < 1e-12) return null;
  const t = ((q.x - p.x) * e.y - (q.y - p.y) * e.x) / den;
  return { x: p.x + d.x * t, y: p.y + d.y * t };
}

function segmentsCross(a: XY, b: XY, c: XY, d: XY): boolean {
  const o = (p: XY, q: XY, r: XY) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = o(c, d, a);
  const d2 = o(c, d, b);
  const d3 = o(a, b, c);
  const d4 = o(a, b, d);
  return ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) && ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9));
}

export function isSimple(p: XY[]): boolean {
  const n = p.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue;
      if (segmentsCross(p[i], p[(i + 1) % n], p[j], p[(j + 1) % n])) return false;
    }
  }
  return true;
}

/**
 * The polygon moved `d` m inwards: every edge shifted along its inward
 * normal and the corners re-joined. Edges that the shift turns around (short
 * edges at concave spots) are dropped and the rest re-joined, the way a
 * straight skeleton collapses them. Null once nothing is left or the result
 * would cross itself.
 */
export function insetPolygon(poly: XY[], d: number): XY[] | null {
  let p = poly.filter((q, i) => Math.hypot(q.x - poly[(i + 1) % poly.length].x, q.y - poly[(i + 1) % poly.length].y) > 1e-6);
  if (p.length < 3) return null;
  if (signedArea(p) < 0) p = [...p].reverse();
  // Edges as (point, unit direction), shifted left (inwards for CCW).
  let lines = p.map((a, i) => {
    const b = p[(i + 1) % p.length];
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    const dir = { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
    return { o: { x: a.x - dir.y * d, y: a.y + dir.x * d }, dir };
  });
  for (let guard = 0; guard < 4 * p.length + 4; guard++) {
    if (lines.length < 3) return null;
    const n = lines.length;
    const verts: (XY | null)[] = lines.map((l, i) => lineIntersect(lines[(i - 1 + n) % n].o, lines[(i - 1 + n) % n].dir, l.o, l.dir));
    // Parallel neighbours: drop the later one (same line, or a collapsed sliver).
    const par = verts.findIndex((v) => v === null);
    if (par >= 0) {
      lines = lines.filter((_, i) => i !== par);
      continue;
    }
    const vs = verts as XY[];
    let flipped = -1;
    let worst = 0;
    for (let i = 0; i < n; i++) {
      const a = vs[i];
      const b = vs[(i + 1) % n];
      const along = (b.x - a.x) * lines[i].dir.x + (b.y - a.y) * lines[i].dir.y;
      if (along < worst) {
        worst = along;
        flipped = i;
      }
    }
    if (flipped < 0) {
      if (signedArea(vs) <= 1e-6 || !isSimple(vs)) return null;
      return vs;
    }
    lines = lines.filter((_, i) => i !== flipped);
  }
  return null;
}

// ------------------------------------------------------------------ cells

/** One straight piece on a lane line: from u0 to u1 along the line at offset v. */
export interface LaneSeg {
  u0: number;
  u1: number;
  /** Index of the line it lies on. */
  line: number;
}

/**
 * Group lane pieces into cells: runs of pieces on neighbouring lines that
 * overlap one to one, so each cell can be flown back and forth without
 * crossing a gap. A shape without holes or bays is one cell.
 */
export function laneCells<T extends LaneSeg>(lines: T[][]): T[][] {
  const cells: T[][] = [];
  let open: { seg: T; cell: number }[] = [];
  const overlaps = (a: LaneSeg, b: LaneSeg) => Math.min(a.u1, b.u1) - Math.max(a.u0, b.u0) > 0;
  for (const segs of lines) {
    const next: { seg: T; cell: number }[] = [];
    for (const s of segs) {
      const above = open.filter((o) => overlaps(o.seg, s));
      const one = above.length === 1 && segs.filter((x) => overlaps(above[0].seg, x)).length === 1 && above[0].seg.line === s.line - 1;
      if (one) {
        cells[above[0].cell].push(s);
        next.push({ seg: s, cell: above[0].cell });
      } else {
        cells.push([s]);
        next.push({ seg: s, cell: cells.length - 1 });
      }
    }
    open = next;
  }
  return cells;
}
