// A vehicle's trail on a Leaflet map, drawn in pieces (lib/trailLine.ts
// ChunkedTrail) so each new point repaints only the newest piece.
import L from "leaflet";
import { ChunkedTrail, type TrailPoint } from "../lib/trailLine";

export interface TrailLayer {
  /** Draw `points`; the ones drawn last time are unchanged. Returns how many are drawn. */
  sync(points: TrailPoint[]): number;
  /** Draw `points` from scratch (the trail was replaced or cleared). */
  reset(points: TrailPoint[]): number;
  setStyle(style: L.PathOptions): void;
  /** Take the trail off its map or group. */
  remove(): void;
}

/** A trail drawn into `parent` (the map or a layer group) with these line options. */
export function trailLayer(parent: L.Map | L.LayerGroup, options: L.PolylineOptions): TrailLayer {
  // Butt ends: neighbouring pieces meet at a shared point without a darker dot where their round caps overlap.
  const opts: L.PolylineOptions = { ...options, lineCap: "butt" };
  const trail = new ChunkedTrail<L.LatLng, L.Polyline>(
    {
      make: (pts) => {
        const line = L.polyline(pts, opts);
        parent.addLayer(line);
        return line;
      },
      drop: (line) => parent.removeLayer(line),
    },
    L.latLng,
  );
  return {
    sync: (points) => trail.sync(points),
    reset: (points) => trail.reset(points),
    setStyle: (style) => {
      Object.assign(opts, style);
      for (const l of trail.pieces) l.setStyle(style);
    },
    remove: () => trail.clear(),
  };
}
