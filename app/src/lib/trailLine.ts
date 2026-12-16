/**
 * Keeps a map line in step with a growing list of points (a vehicle's trail).
 *
 * Leaflet's `addLatLng` re-projects and re-clips the WHOLE line on every call,
 * so adding the points one by one costs O(n²): a map opened on a trail of a
 * few thousand points (an app left running for hours) froze for seconds on its
 * first frame. New points are appended in one go and the line is redrawn once.
 */
export interface TrailLine<P> {
  getLatLngs(): unknown;
  getBounds(): { extend(p: P): unknown };
  setLatLngs(points: [number, number][]): unknown;
  redraw(): unknown;
}

/**
 * Draw `points` on `line`, which already shows the first `drawn` of them.
 * Returns how many points the line shows now. `toPoint` makes the line's own
 * point type (`L.latLng`).
 */
export function syncTrail<P>(line: TrailLine<P>, points: [number, number][], drawn: number, toPoint: (p: [number, number]) => P): number {
  const n = points.length;
  if (n === drawn) return drawn;
  // Cleared, trimmed or drawn for the first time: one rebuild.
  if (n < drawn || drawn === 0) {
    line.setLatLngs(points);
    return n;
  }
  const own = line.getLatLngs() as P[];
  const bounds = line.getBounds();
  for (let i = drawn; i < n; i++) {
    const p = toPoint(points[i]);
    own.push(p);
    bounds.extend(p);
  }
  line.redraw();
  return n;
}
