// A vehicle's trail on the 3D map, kept in step with the trail the 2D map
// draws (live.trail for the active vehicle, fleetLive.trails for the others),
// so 3D shows the whole flight so far, not only what was flown since it opened.
import type { TrailPoint } from "../../lib/trailLine";

/** What a trail drawn from `drawn` of a list needs now that the list has `n` points. */
export function trailStep(drawn: number, n: number, replaced: boolean): "none" | "append" | "rebuild" {
  if (replaced || n < drawn) return "rebuild";
  return n === drawn ? "none" : "append";
}

/** The points of `points[from..]` that know their height, placed with `place`. */
export function placed<T>(points: readonly TrailPoint[], from: number, place: (lat: number, lon: number, alt: number) => T): T[] {
  const out: T[] = [];
  for (let i = from; i < points.length; i++) {
    const [lat, lon, alt] = points[i];
    if (alt !== undefined && Number.isFinite(alt)) out.push(place(lat, lon, alt));
  }
  return out;
}

/**
 * A trail line: append new points, rebuild when the list was replaced, trimmed
 * or heights draw differently. Cesium re-uploads a polyline whenever its
 * positions change, so new points are taken at most every `everyMs`.
 */
export class Trail3D<T> {
  private drawn = 0;
  /** The list's first point when last drawn: another one means it was trimmed or history was put in front. */
  private first: TrailPoint | undefined;
  private positions: T[] = [];
  private at = 0;

  constructor(
    private readonly set: (positions: T[]) => void,
    private readonly place: (lat: number, lon: number, alt: number) => T,
    private readonly everyMs = 250,
  ) {}

  /** Bring the line up to `points`. `replaced` when the list is a new one. Returns whether the line changed. */
  sync(points: readonly TrailPoint[], replaced: boolean, now: number): boolean {
    const step = trailStep(this.drawn, points.length, replaced || points[0] !== this.first);
    if (step === "none") return false;
    if (step === "append" && now - this.at < this.everyMs) return false;
    this.at = now;
    if (step === "rebuild") this.positions = placed(points, 0, this.place);
    else this.positions = this.positions.concat(placed(points, this.drawn, this.place));
    this.drawn = points.length;
    this.first = points[0];
    this.set(this.positions);
    return true;
  }
}
