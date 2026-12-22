// The route on the 3D map as pieces of one look each. Pure (tested); drawn by
// components/map3d/route3d.ts.
import { obstacles } from "./clearance";
import { routeParts, type MissionProgress } from "./missionProgress";
import type { Profile } from "./terrainProfile";

/** The look of a piece: ahead, flown, skipped, low over the ground, into the ground. */
export type PieceKind = "ahead" | "flown" | "skipped" | "low" | "hit";

/** A point of the route as drawn. */
export interface RoutePoint {
  lat: number;
  lon: number;
  /** Metres above sea level. */
  amsl: number;
  /** The ground under it; the route's own height where the ground isn't known. */
  ground: number;
}
export interface RoutePiece {
  kind: PieceKind;
  points: RoutePoint[];
}

/** Deeper than this it is under the ground, whatever leg it is on: the climb out and the landing touch it. */
const UNDER_M = 3;
/** Whether the route is inside the ground (or a building) at sample `i`. `h`: what stands there; `low`: it counts as too low there. */
export const isUnder = (p: Profile, h: (number | null)[], low: boolean[], i: number) => p.planned[i] !== null && h[i] !== null && p.planned[i]! < h[i]! - (low[i] ? 0 : UNDER_M);

/**
 * The route cut into pieces of one look. It has no gaps where only the ground
 * isn't known, nor where it runs under the ground: that part is a "hit".
 * `low` marks the samples under the minimum clearance; what is already flown
 * keeps its orange there, since there is nothing left to fix.
 */
export function routePieces(p: Profile, low: boolean[], tops: (number | null)[] | null, progress: MissionProgress | null): RoutePiece[] {
  const { h } = obstacles(p, tops);
  const parts = routeParts(p.vertices, progress);
  const cuts = parts.slice(1).map((x) => x.from);
  const stateAt = (d: number) => parts.find((x) => d <= x.to)?.state ?? parts[parts.length - 1]?.state ?? "ahead";
  const at = (i: number): RoutePoint | null => {
    const a = p.planned[i];
    return a === null ? null : { lat: p.samples[i].lat, lon: p.samples[i].lon, amsl: a, ground: p.ground[i] ?? a };
  };
  const out: RoutePiece[] = [];
  let open: RoutePiece | null = null;
  const add = (kind: PieceKind, a: RoutePoint, b: RoutePoint) => {
    if (open && open.kind === kind) open.points.push(b);
    else out.push((open = { kind, points: [a, b] }));
  };
  for (let i = 1; i < p.samples.length; i++) {
    const [a, b] = [at(i - 1), at(i)];
    if (!a || !b) {
      open = null;
      continue;
    }
    const [da, db] = [p.samples[i - 1].d, p.samples[i].d];
    const hits = [i - 1, i].some((k) => isUnder(p, h, low, k));
    const under = low[i - 1] || low[i] || hits;
    const kind = (d: number): PieceKind => {
      const s = stateAt(d);
      return s === "ahead" && under ? (hits ? "hit" : "low") : s;
    };
    let [from, start] = [da, a];
    for (const c of cuts) {
      if (c <= da || c >= db) continue;
      const f = (c - da) / (db - da);
      const mid = { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, amsl: a.amsl + (b.amsl - a.amsl) * f, ground: a.ground + (b.ground - a.ground) * f };
      add(kind((from + c) / 2), start, mid);
      [from, start] = [c, mid];
    }
    add(kind((from + db) / 2), start, b);
  }
  return out;
}
