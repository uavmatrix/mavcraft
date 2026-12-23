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

/** Height of the light over the horizon, and its side: south-east on the northern half, as the sun stands when
 *  satellites take their pictures (their own shadows then fall the same way); north-east on the southern half. */
const SUN_UP = (42 * Math.PI) / 180;
const SUN_AZ = (140 * Math.PI) / 180;
/** Darkest a slope gets, and brightest (0..1 of the shadow and light colours over the map). */
const SHADE = { dark: 0.62, darkMax: 0.6, light: 0.3, lightMax: 0.22 };

/**
 * Sunlight on an elevation tile as see-through pixels to lay over the map: flat ground stays as it is,
 * slopes away from the sun get darker, slopes facing it a little lighter. `h` is `size` × `size` heights (m)
 * of web-mercator tile row `y` at zoom `z`.
 */
export function sunShade(h: Float32Array, size: number, z: number, y: number): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(size * size * 4);
  const n = 2 ** z;
  const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n)));
  const m = ((2 * Math.PI * 6378137) / (n * size)) * Math.cos(lat);
  const az = lat >= 0 ? SUN_AZ : Math.PI - SUN_AZ;
  // Light direction over the ground, relative to its upward part: flat ground is 1.
  const e = Math.sin(az) / Math.tan(SUN_UP);
  const s = -Math.cos(az) / Math.tan(SUN_UP);
  for (let j = 0; j < size; j++) {
    const up = Math.max(0, j - 1) * size;
    const dn = Math.min(size - 1, j + 1) * size;
    const ky = 1 / (((dn - up) / size) * m);
    for (let i = 0; i < size; i++) {
      const w = Math.max(0, i - 1);
      const r = Math.min(size - 1, i + 1);
      const de = (h[j * size + r] - h[j * size + w]) / ((r - w) * m);
      const ds = (h[dn + i] - h[up + i]) * ky;
      const light = Math.max(0, 1 - de * e - ds * s) / Math.sqrt(1 + de * de + ds * ds);
      const o = (j * size + i) * 4;
      if (light < 1) {
        out[o] = 8;
        out[o + 1] = 14;
        out[o + 2] = 30;
        out[o + 3] = 255 * Math.min(SHADE.darkMax, (1 - light) * SHADE.dark);
      } else {
        out[o] = 255;
        out[o + 1] = 243;
        out[o + 2] = 214;
        out[o + 3] = 255 * Math.min(SHADE.lightMax, (light - 1) * SHADE.light);
      }
    }
  }
  return out;
}

/** Haze per metre of view, near the ground. */
const HAZE = 6.5e-5;
/** Above this height (m) the haze thins out, so a view from high up stays clear. */
const HAZE_TOP = 2000;

/** How thick the haze is from a camera this high (m). */
export const hazeDensity = (height: number) => HAZE * Math.min(1, HAZE_TOP / Math.max(1, height));
