// Coordinate formatting for the map readouts: decimal degrees, degrees minutes
// seconds, and MGRS (UTM zone, 100 km square, easting and northing).

export type CoordFormat = "dec" | "dms" | "mgrs";
export const COORD_FORMATS: CoordFormat[] = ["dec", "dms", "mgrs"];

export function fmtCoord(lat: number, lon: number, f: CoordFormat): string {
  if (f === "dms") return `${dms(lat, "N", "S")} ${dms(lon, "E", "W")}`;
  if (f === "mgrs") return mgrs(lat, lon) ?? "—";
  return `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
}

function dms(v: number, pos: string, neg: string): string {
  const a = Math.abs(v);
  let d = Math.floor(a);
  let m = Math.floor((a - d) * 60);
  let s = (a - d - m / 60) * 3600;
  // 59.995 s rounds to 60.00: carry it.
  if (s >= 59.995) {
    s = 0;
    m += 1;
  }
  if (m >= 60) {
    m = 0;
    d += 1;
  }
  return `${d}°${String(m).padStart(2, "0")}'${s.toFixed(2).padStart(5, "0")}"${v < 0 ? neg : pos}`;
}

// ------------------------------------------------------------ UTM / MGRS

const A = 6378137;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
const EP2 = E2 / (1 - E2);
const K0 = 0.9996;
const rad = (d: number) => (d * Math.PI) / 180;

export interface Utm {
  zone: number;
  band: string;
  easting: number;
  northing: number;
}

const BANDS = "CDEFGHJKLMNPQRSTUVWX";

/** WGS84 to UTM, with the Norway and Svalbard zone exceptions. Null outside 80°S..84°N. */
export function toUtm(lat: number, lon: number): Utm | null {
  if (!(lat >= -80 && lat <= 84) || !isFinite(lon)) return null;
  lon = ((((lon + 180) % 360) + 360) % 360) - 180;
  let zone = Math.floor((lon + 180) / 6) + 1;
  if (zone > 60) zone = 60;
  if (lat >= 56 && lat < 64 && lon >= 3 && lon < 12) zone = 32;
  if (lat >= 72) {
    if (lon >= 0 && lon < 9) zone = 31;
    else if (lon >= 9 && lon < 21) zone = 33;
    else if (lon >= 21 && lon < 33) zone = 35;
    else if (lon >= 33 && lon < 42) zone = 37;
  }
  const band = BANDS[Math.min(19, Math.floor((lat + 80) / 8))];
  const l0 = rad((zone - 1) * 6 - 180 + 3);
  const p = rad(lat);
  const n = A / Math.sqrt(1 - E2 * Math.sin(p) ** 2);
  const t = Math.tan(p) ** 2;
  const c = EP2 * Math.cos(p) ** 2;
  const a = Math.cos(p) * (rad(lon) - l0);
  const m =
    A *
    ((1 - E2 / 4 - (3 * E2 ** 2) / 64 - (5 * E2 ** 3) / 256) * p -
      ((3 * E2) / 8 + (3 * E2 ** 2) / 32 + (45 * E2 ** 3) / 1024) * Math.sin(2 * p) +
      ((15 * E2 ** 2) / 256 + (45 * E2 ** 3) / 1024) * Math.sin(4 * p) -
      ((35 * E2 ** 3) / 3072) * Math.sin(6 * p));
  const easting = K0 * n * (a + ((1 - t + c) * a ** 3) / 6 + ((5 - 18 * t + t * t + 72 * c - 58 * EP2) * a ** 5) / 120) + 500000;
  let northing =
    K0 * (m + n * Math.tan(p) * (a ** 2 / 2 + ((5 - t + 9 * c + 4 * c * c) * a ** 4) / 24 + ((61 - 58 * t + t * t + 600 * c - 330 * EP2) * a ** 6) / 720));
  if (lat < 0) northing += 10000000;
  return { zone, band, easting, northing };
}

const COL_SETS = ["ABCDEFGH", "JKLMNPQR", "STUVWXYZ"];
const ROWS = "ABCDEFGHJKLMNPQRSTUV";

/** MGRS at 1 m precision, e.g. "32V NM 97553 34887". Null near the poles (UPS is not covered). */
export function mgrs(lat: number, lon: number): string | null {
  const u = toUtm(lat, lon);
  if (!u) return null;
  const e = Math.floor(u.easting);
  const nn = Math.floor(u.northing);
  const col = COL_SETS[(u.zone - 1) % 3][Math.floor(e / 100000) - 1];
  const rowOffset = u.zone % 2 === 0 ? 5 : 0;
  const row = ROWS[(Math.floor(nn / 100000) + rowOffset) % 20];
  const pad = (v: number) => String(v % 100000).padStart(5, "0");
  return `${u.zone}${u.band} ${col}${row} ${pad(e)} ${pad(nn)}`;
}
