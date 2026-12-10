// Small pure helpers for the 3D view (no Cesium), so they can be tested.

const MAX_LAT = 85.0511287798066;

/** Web-mercator zoom of the elevation tiles used for a geographic terrain level:
 *  about one elevation pixel per terrain sample, at most the source's zoom 12. */
export function terrainZoom(level: number): number {
  return Math.max(0, Math.min(12, level - 2));
}

/** The web-mercator tile holding a point, and where in it (0..1 from the top left). */
export function mercatorTile(lat: number, lon: number, z: number): { x: number; y: number; fx: number; fy: number } {
  const n = 2 ** z;
  const la = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const r = (la * Math.PI) / 180;
  const X = ((lon + 180) / 360) * n;
  const Y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  const x = Math.min(n - 1, Math.max(0, Math.floor(X)));
  const y = Math.min(n - 1, Math.max(0, Math.floor(Y)));
  return { x, y, fx: Math.min(1, Math.max(0, X - x)), fy: Math.min(1, Math.max(0, Y - y)) };
}

/** Height the 3D view draws something at: metres above sea level, lifted by
 *  the geoid height there onto the WGS84 ellipsoid, and stretched like the
 *  terrain is. */
export function drawHeight(amsl: number, geoid: number, exaggeration: number): number {
  return (amsl + geoid) * exaggeration;
}

/** Metres a waypoint moves for a drag of `dy` pixels (up is positive) at
 *  `mpp` metres per pixel, rounded to whole metres. */
export function dragMetres(dy: number, mpp: number, exaggeration: number): number {
  return Math.round((dy * mpp) / Math.max(0.1, exaggeration));
}

/** Bounds of the points, padded, for framing the camera; null for none. */
export function frame(points: { lat: number; lon: number }[], pad = 0.15): { west: number; south: number; east: number; north: number } | null {
  if (!points.length) return null;
  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (const p of points) {
    west = Math.min(west, p.lon);
    east = Math.max(east, p.lon);
    south = Math.min(south, p.lat);
    north = Math.max(north, p.lat);
  }
  // At least ~300 m across, so a single point isn't a pinhole.
  const dLat = Math.max(north - south, 0.003);
  const dLon = Math.max(east - west, 0.003 / Math.max(0.2, Math.cos((south * Math.PI) / 180)));
  const cLat = (north + south) / 2;
  const cLon = (east + west) / 2;
  return {
    west: cLon - (dLon / 2) * (1 + pad * 2),
    east: cLon + (dLon / 2) * (1 + pad * 2),
    south: cLat - (dLat / 2) * (1 + pad * 2),
    north: cLat + (dLat / 2) * (1 + pad * 2),
  };
}
