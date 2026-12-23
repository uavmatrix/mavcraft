// What the map shows when a plan is opened from a file or the library.
import type { LatLon, MissionItem } from "./core";
import { destination } from "./geo";
import type { FenceZone } from "./geofence";
import { isNavWithPosition } from "./mission";

/**
 * The corners of what was opened. Its waypoints and camera targets, or with
 * none of those its fence and rally points: a wide fence would leave the
 * route tiny. Never home alone, which is often a leftover of another place.
 * Empty when nothing has a place. South-west first; east is over 180 when it
 * lies across that line.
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
  const lat = points.map((p) => p.lat).sort((a, b) => a - b);
  const lon = points.map((p) => p.lon).sort((a, b) => a - b);
  // The widest gap between them is outside: a plan across 180° goes on east of it, past 180.
  let west = 0;
  let gap = lon[0] + 360 - lon[lon.length - 1];
  for (let i = 1; i < lon.length; i++) {
    if (lon[i] - lon[i - 1] > gap) {
      gap = lon[i] - lon[i - 1];
      west = i;
    }
  }
  return [
    [lat[0], lon[west]],
    [lat[lat.length - 1], west ? lon[west - 1] + 360 : lon[lon.length - 1]],
  ];
}
