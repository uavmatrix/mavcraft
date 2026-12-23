/**
 * Keeps a map line in step with a growing list of points (a vehicle's trail).
 *
 * Leaflet's `addLatLng` re-projects and re-clips the WHOLE line on every call,
 * so adding the points one by one costs O(n²): a map opened on a trail of a
 * few thousand points (an app left running for hours) froze for seconds on its
 * first frame. New points are appended in one go and the line is redrawn once,
 * and a long trail is split into pieces so that redraw stays short.
 */
/** A trail point: latitude, longitude and, when known, height above sea level in metres (the 3D map draws trails at height). */
export type TrailPoint = [lat: number, lon: number, alt?: number];

export interface TrailLine<P> {
  getLatLngs(): unknown;
  getBounds(): { extend(p: P): unknown };
  setLatLngs(points: TrailPoint[]): unknown;
  redraw(): unknown;
}

/** Points per piece of a chunked trail. */
export const TRAIL_CHUNK = 256;

/**
 * A long trail drawn as several lines of at most `size` points each, so a new
 * point re-projects and repaints only the last piece, not the whole trail
 * (Leaflet's `redraw` projects every point of a line and repaints its whole
 * bounds). Neighbouring pieces share their end point, so the line has no gaps.
 */
export class ChunkedTrail<P, Line extends TrailLine<P>> {
  private lines: Line[] = [];
  private counts: number[] = [];
  private drawn = 0;
  /** The first point drawn: another one means the trail is another one. */
  private first: TrailPoint | undefined;

  constructor(
    private readonly host: { make: (points: TrailPoint[]) => Line; drop: (line: Line) => void },
    private readonly toPoint: (p: TrailPoint) => P,
    readonly size = TRAIL_CHUNK,
  ) {}

  /** The pieces drawn now (to restyle them). */
  get pieces(): readonly Line[] {
    return this.lines;
  }

  /** Draw `points`, of which the first ones drawn last time are unchanged. Returns how many are drawn. */
  sync(points: TrailPoint[]): number {
    const n = points.length;
    // Cleared, trimmed, another vehicle's or drawn for the first time: one rebuild.
    if (n < this.drawn || points[0] !== this.first) return this.reset(points);
    if (n === this.drawn) return n;
    let i = this.drawn;
    const last = this.lines.length - 1;
    const room = this.size - this.counts[last];
    if (room > 0) {
      const line = this.lines[last];
      const own = line.getLatLngs() as P[];
      const bounds = line.getBounds();
      const end = Math.min(n, i + room);
      for (; i < end; i++) {
        const p = this.toPoint(points[i]);
        own.push(p);
        bounds.extend(p);
      }
      this.counts[last] += end - this.drawn;
      line.redraw();
    }
    // New pieces start at the last point drawn, so the line stays joined.
    while (i < n) {
      const end = Math.min(n, i - 1 + this.size);
      this.add(points.slice(i - 1, end));
      i = end;
    }
    this.drawn = n;
    return n;
  }

  /** Redraw from scratch (the trail was replaced). */
  reset(points: TrailPoint[]): number {
    this.clear();
    const n = points.length;
    for (let start = 0; start < n; ) {
      const end = Math.min(n, start + this.size);
      this.add(points.slice(start, end));
      if (end === n) break;
      start = end - 1;
    }
    this.drawn = n;
    this.first = points[0];
    return n;
  }

  /** Take every piece off the map. */
  clear() {
    for (const l of this.lines) this.host.drop(l);
    this.lines = [];
    this.counts = [];
    this.drawn = 0;
    this.first = undefined;
  }

  private add(points: TrailPoint[]) {
    this.lines.push(this.host.make(points));
    this.counts.push(points.length);
  }
}
