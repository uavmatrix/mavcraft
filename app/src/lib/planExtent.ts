// What the map shows when a plan is opened from a file or the library.
import type { LatLon, MissionItem } from "./core";
import { destination } from "./geo";
import type { FenceZone } from "./geofence";
import { isNavWithPosition } from "./mission";

/**
 * The corners of what was opened. Its waypoints and camera targets, or with
 * none of those its fence and rally points: a wide fence would leave the
 * route tiny. Never home alone, which is often a leftover of another place.
 * Empty when nothing has a place.
 */
export function planExtent(mission: MissionItem[], zones: FenceZone[], rally: LatLon[]): [number, number][] {
  const points: LatLon[] = mission
    .slice(1)
    .filter(isNavWithPosition)
    .map((it) => ({ lat: it.x, lon: it.y }));
  if (!points.length) {
    for (const z of zones) {
      if (z.kind === "polygon") points.push(...z.points);
      else if (z.points.length) points.push(...[0, 90, 180, 270].map((b) => destination(z.points[0].lat, z.points[0].lon, b, z.radius)));
    }
    points.push(...rally);
  }
  if (!points.length) return [];
  const lat = points.map((p) => p.lat);
  const lon = points.map((p) => p.lon);
  // Not Math.min(...lat): a plan can have more rows than a call takes arguments.
  const min = (v: number[]) => v.reduce((a, b) => Math.min(a, b));
  const max = (v: number[]) => v.reduce((a, b) => Math.max(a, b));
  return [
    [min(lat), min(lon)],
    [max(lat), max(lon)],
  ];
}
