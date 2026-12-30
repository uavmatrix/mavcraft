// Weather on the maps and the launch-site briefing: settings, the core's
// types, and pure helpers (wind sampling, colours, go/no-go against the
// user's limits). Fetching and caching live in lib/weatherData.ts; the map
// layers are components/weatherLayer.ts (2D) and map3d/weather3d.ts (3D).
import { definePrefs } from "./prefs";

/** Size a new weather gadget starts with, px. */
export const WEATHER_SIZE = { w: 280, h: 150 };

/** Heights the core has winds for: metres above the ground, then pressure levels. */
export const LEVELS = [
  "10m",
  "80m",
  "120m",
  "180m",
  "925hPa",
  "850hPa",
  "700hPa",
] as const;
export type Level = (typeof LEVELS)[number];
/** Typical height of each level above the ground, m (pressure levels vary with the weather). */
export const LEVEL_HEIGHT: Record<Level, number> = {
  "10m": 10,
  "80m": 80,
  "120m": 120,
  "180m": 180,
  "925hPa": 760,
  "850hPa": 1500,
  "700hPa": 3000,
};

export type RadarSource = "rainviewer" | "nexrad" | "custom";
export type WindStyle = "particles" | "arrows";
export type Density = "low" | "medium" | "high";
/** Where the briefing gadget reports for. */
export type BriefSite = "home" | "vehicle" | "map";

export interface WeatherPrefs {
  radar: boolean;
  radarSource: RadarSource;
  /** Tile URL with {z}/{x}/{y} for the custom source. */
  radarUrl: string;
  /** 0.2..1. */
  radarOpacity: number;
  /** Loop the last two hours instead of showing the latest image. */
  radarLoop: boolean;
  wind: boolean;
  /** "auto" follows the active vehicle's height. */
  windLevel: Level | "auto";
  windStyle: WindStyle;
  windDensity: Density;
  /** Hours ahead of now the wind field shows (0..12). */
  windHour: number;
  /** Speed under each arrow / at the particles' legend. */
  windLegend: boolean;
  /** The bar on the map with the radar's time slider and the wind scale. */
  bar: boolean;
  briefSite: BriefSite;
  // Limits for the go/no-go marks, SI units.
  maxWind: number;
  maxGust: number;
  /** mm in an hour. */
  maxRain: number;
  /** %. */
  maxThunder: number;
  minTemp: number;
  maxTemp: number;
  maxKp: number;
  /** Winds aloft up to this height count against maxWind, m. */
  aloftCheckM: number;
}

export const WEATHER_DEFAULTS: WeatherPrefs = {
  radar: false,
  radarSource: "rainviewer",
  radarUrl: "",
  radarOpacity: 0.65,
  radarLoop: true,
  wind: false,
  windLevel: "auto",
  windStyle: "particles",
  windDensity: "medium",
  windHour: 0,
  windLegend: true,
  bar: true,
  briefSite: "home",
  maxWind: 10,
  maxGust: 13,
  maxRain: 0.5,
  maxThunder: 10,
  minTemp: -10,
  maxTemp: 40,
  maxKp: 5,
  aloftCheckM: 120,
};

export const useWeatherPrefs = definePrefs<WeatherPrefs>(
  "weather",
  WEATHER_DEFAULTS,
);

// ---------------------------------------------------------------- core types

export interface Hour {
  t: number;
  temp: number | null;
  feels: number | null;
  wind: number | null;
  wind_from: number | null;
  gust: number | null;
  rain: number | null;
  rain_prob: number | null;
  thunder_prob: number | null;
  /** Thunder is forecast, where nobody gives a chance of it. */
  thunder: boolean;
  cloud: number | null;
  cloud_low: number | null;
  fog: number | null;
  humidity: number | null;
  dew_point: number | null;
  pressure: number | null;
  symbol: string;
}

export interface LevelSeries {
  level: Level;
  agl: boolean;
  height: (number | null)[];
  speed: (number | null)[];
  from: (number | null)[];
}

export interface Aloft {
  lat: number;
  lon: number;
  elevation: number | null;
  times: number[];
  levels: LevelSeries[];
  gust: (number | null)[];
}

export interface Kp {
  now: number;
  max24: number;
  max24_t: number;
  series: [number, number, boolean][];
}

export interface Briefing {
  lat: number;
  lon: number;
  surface: Hour[] | null;
  surface_error: string | null;
  aloft: Aloft | null;
  aloft_error: string | null;
  kp: Kp | null;
  kp_error: string | null;
}

export interface WindGrid {
  bbox: [number, number, number, number];
  cols: number;
  rows: number;
  level: Level;
  times: number[];
  /** Per hour, per point row by row from the south-west: m/s towards east / north. */
  u: number[][];
  v: number[][];
  /** Pressure levels: the level's mean height above sea level, m. Null for metre (above ground) levels. */
  msl?: number | null;
}

export interface RadarFrame {
  t: number;
  url: string;
}

// ---------------------------------------------------------------- errors

/**
 * A known kind of failure in the core's weather error text, so the card can
 * say it in the user's language: no connection to the service, or the
 * service asking to slow down. Null: show the core's text as it is.
 */
export function weatherErrorKind(
  raw: string | null | undefined,
): "offline" | "busy" | null {
  if (!raw) return null;
  if (raw.startsWith("offline:")) return "offline";
  if (raw.includes("HTTP 429")) return "busy";
  return null;
}

// ---------------------------------------------------------------- radar sources

/** Iowa Environmental Mesonet's US NEXRAD mosaic: public domain, every 5 minutes, the last 50. */
const NEXRAD =
  "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913{m}/{z}/{x}/{y}.png";

/** The US mosaic as frames, oldest first, for `now` (ms). */
export function nexradFrames(now: number): RadarFrame[] {
  const base = Math.floor(now / 300_000) * 300;
  // The mosaic names are relative ("50 min ago"), so each refresh gets new
  // URLs: the maps then load new tiles instead of keeping the old images.
  return [50, 45, 40, 35, 30, 25, 20, 15, 10, 5, 0].map((m) => ({
    t: base - m * 60,
    url: `${NEXRAD.replace("{m}", m ? `-m${String(m).padStart(2, "0")}m` : "")}?t=${base}`,
  }));
}

/** A user's tile URL is used only when it is https and has {z}, {x} and {y}. */
export function validTileUrl(u: string): boolean {
  // https, or plain http from a tile server on this computer.
  return (
    /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)[:/])[^\s]+$/.test(u) &&
    u.includes("{z}") &&
    u.includes("{x}") &&
    u.includes("{y}")
  );
}

/** The deepest zoom each source has tiles for (the map scales them up beyond it). */
export const RADAR_MAX_ZOOM: Record<RadarSource, number> = {
  rainviewer: 7,
  nexrad: 12,
  custom: 18,
};

// ---------------------------------------------------------------- wind

/** Speed (m/s) and the direction it comes from (degrees) of a u/v pair. */
export function fromUv(u: number, v: number): { speed: number; from: number } {
  const speed = Math.hypot(u, v);
  const to = (Math.atan2(u, v) * 180) / Math.PI;
  return { speed, from: (((to + 180) % 360) + 360) % 360 };
}

/** The hour index (fractional) of `t` (unix s) in the grid's times, clamped. */
export function hourIndex(times: number[], t: number): number {
  if (times.length < 2) return 0;
  if (t <= times[0]) return 0;
  const last = times.length - 1;
  if (t >= times[last]) return last;
  let i = 0;
  while (i < last && times[i + 1] <= t) i++;
  return i + (t - times[i]) / (times[i + 1] - times[i]);
}

/**
 * The wind at a point, bilinear between grid points and linear between hours,
 * or null outside the grid. `h` is a fractional hour index.
 */
export function sampleWind(
  g: WindGrid,
  lat: number,
  lon: number,
  h: number,
): [number, number] | null {
  const [s, w, n, e] = g.bbox;
  if (lat < s || lat > n || lon < w || lon > e || !g.u.length) return null;
  const fx = g.cols > 1 ? ((lon - w) / (e - w)) * (g.cols - 1) : 0;
  const fy = g.rows > 1 ? ((lat - s) / (n - s)) * (g.rows - 1) : 0;
  const x0 = Math.min(Math.floor(fx), Math.max(0, g.cols - 2));
  const y0 = Math.min(Math.floor(fy), Math.max(0, g.rows - 2));
  const x1 = Math.min(x0 + 1, g.cols - 1);
  const y1 = Math.min(y0 + 1, g.rows - 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const hi = Math.max(0, Math.min(g.u.length - 1, h));
  const h0 = Math.floor(hi);
  const h1 = Math.min(h0 + 1, g.u.length - 1);
  const th = hi - h0;
  const at = (arr: number[][], hh: number) => {
    const a = arr[hh];
    const p = (x: number, y: number) => a[y * g.cols + x] ?? 0;
    return (
      (p(x0, y0) * (1 - tx) + p(x1, y0) * tx) * (1 - ty) +
      (p(x0, y1) * (1 - tx) + p(x1, y1) * tx) * ty
    );
  };
  const u = at(g.u, h0) * (1 - th) + at(g.u, h1) * th;
  const v = at(g.v, h0) * (1 - th) + at(g.v, h1) * th;
  return [u, v];
}

/** Wind speed colour stops, m/s. */
export const WIND_STOPS: [number, string][] = [
  [0, "#7dd3fc"],
  [4, "#34d399"],
  [8, "#facc15"],
  [12, "#fb923c"],
  [17, "#ef4444"],
  [25, "#d946ef"],
];

const hex = (c: string) =>
  [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));

/** The colour for a wind speed (m/s), blended between the stops. */
export function windColor(ms: number): string {
  const s = WIND_STOPS;
  if (!(ms > s[0][0])) return s[0][1];
  for (let i = 1; i < s.length; i++) {
    if (ms <= s[i][0]) {
      const f = (ms - s[i - 1][0]) / (s[i][0] - s[i - 1][0]);
      const a = hex(s[i - 1][1]);
      const b = hex(s[i][1]);
      return `rgb(${a.map((x, k) => Math.round(x + (b[k] - x) * f)).join(",")})`;
    }
  }
  return s[s.length - 1][1];
}

/**
 * The level for "auto": the one nearest the vehicle. Metre levels are above
 * the ground, so they go by the height above home; pressure levels are above
 * sea level (standard atmosphere heights), so they go by the altitude MSL
 * when it is known.
 */
export function autoLevel(
  heightAgl: number | null | undefined,
  altMsl?: number | null,
): Level {
  const h = Number.isFinite(heightAgl ?? NaN)
    ? Math.max(0, heightAgl as number)
    : 0;
  const msl = Number.isFinite(altMsl ?? NaN) ? (altMsl as number) : h;
  const off = (l: Level) =>
    Math.abs(LEVEL_HEIGHT[l] - (l.endsWith("hPa") ? msl : h));
  let best: Level = "10m";
  for (const l of LEVELS) if (off(l) < off(best)) best = l;
  return best;
}

/** Particles (or arrows) for each density. */
export const DENSITY: Record<
  Density,
  { particles: number; grid: number; arrowPx: number }
> = {
  low: { particles: 350, grid: 4, arrowPx: 110 },
  medium: { particles: 800, grid: 6, arrowPx: 80 },
  high: { particles: 1600, grid: 8, arrowPx: 56 },
};

// ---------------------------------------------------------------- briefing

export type Verdict = "go" | "caution" | "nogo";

export interface Check {
  /** i18n key under weather.why. */
  why: string;
  level: Verdict;
  /** Value and limit for the message, in SI units. */
  value?: number;
  limit?: number;
}

const worse = (a: Verdict, b: Verdict): Verdict =>
  a === "nogo" || b === "nogo"
    ? "nogo"
    : a === "caution" || b === "caution"
      ? "caution"
      : "go";

/** The strongest wind aloft at or below `maxM` above the ground at hour `i`, m/s. */
export function aloftMax(
  a: Aloft | null,
  i: number,
  maxM: number,
): { speed: number; level: Level } | null {
  if (!a || maxM <= 0) return null;
  let best: { speed: number; level: Level } | null = null;
  for (const l of a.levels) {
    const ht = l.height[i];
    const agl =
      ht === null || ht === undefined
        ? null
        : l.agl
          ? ht
          : ht - (a.elevation ?? 0);
    const sp = l.speed[i];
    // A pressure surface under the ground there has no wind to fly in.
    if (
      agl === null ||
      sp === null ||
      sp === undefined ||
      agl <= 0 ||
      agl > maxM
    )
      continue;
    if (!best || sp > best.speed) best = { speed: sp, level: l.level };
  }
  return best;
}

/** The aloft hour index nearest unix time `t`. */
export function aloftIndex(a: Aloft | null, t: number): number {
  if (!a || !a.times.length) return 0;
  let best = 0;
  for (let i = 1; i < a.times.length; i++)
    if (Math.abs(a.times[i] - t) < Math.abs(a.times[best] - t)) best = i;
  return best;
}

/** The Kp of the 3-hour slot that holds `t` (unix s), else the current one. */
export function kpAt(kp: Kp, t: number): number {
  for (const [start, v] of kp.series)
    if (t >= start && t < start + 3 * 3600) return v;
  return kp.now;
}

/** Go / caution / no-go for one hour, with the reasons, against the user's limits. */
export function assess(
  h: Hour,
  p: WeatherPrefs,
  aloft: Aloft | null = null,
  kp: Kp | null = null,
): { verdict: Verdict; checks: Check[] } {
  const checks: Check[] = [];
  const over = (
    why: string,
    v: number | null,
    limit: number,
    cautionAt = 0.8,
  ) => {
    if (v === null || !Number.isFinite(v)) return;
    if (v > limit) checks.push({ why, level: "nogo", value: v, limit });
    else if (v > limit * cautionAt)
      checks.push({ why, level: "caution", value: v, limit });
  };
  over("wind", h.wind, p.maxWind);
  over("gust", h.gust, p.maxGust);
  over("rain", h.rain, p.maxRain, 0.5);
  if (h.thunder_prob !== null && h.thunder_prob > p.maxThunder)
    checks.push({
      why: "thunder",
      level: "nogo",
      value: h.thunder_prob,
      limit: p.maxThunder,
    });
  else if (h.thunder_prob !== null && h.thunder_prob > p.maxThunder / 2)
    checks.push({
      why: "thunder",
      level: "caution",
      value: h.thunder_prob,
      limit: p.maxThunder,
    });
  // A forecast that says thunder without a chance is over any limit but "any chance will do".
  else if (h.thunder && p.maxThunder < 100)
    checks.push({ why: "thunderForecast", level: "nogo" });
  if (h.temp !== null && (h.temp < p.minTemp || h.temp > p.maxTemp))
    checks.push({
      why: h.temp < p.minTemp ? "cold" : "hot",
      level: "nogo",
      value: h.temp,
      limit: h.temp < p.minTemp ? p.minTemp : p.maxTemp,
    });
  // Ice on props: near freezing in cloud or fog.
  if (
    h.temp !== null &&
    h.temp <= 2 &&
    h.temp >= -12 &&
    ((h.fog ?? 0) > 20 || (h.humidity ?? 0) >= 95)
  )
    checks.push({ why: "icing", level: "caution" });
  if ((h.fog ?? 0) > 30)
    checks.push({ why: "fog", level: "caution", value: h.fog ?? 0 });
  const up = aloftMax(aloft, aloftIndex(aloft, h.t), p.aloftCheckM);
  if (up && up.speed > p.maxWind)
    checks.push({
      why: "aloft",
      level: "caution",
      value: up.speed,
      limit: p.maxWind,
    });
  const k = kp ? kpAt(kp, h.t) : null;
  if (k !== null && k >= p.maxKp)
    checks.push({ why: "kp", level: "caution", value: k, limit: p.maxKp });
  // What could not be checked is never a pass: say so instead of "Go".
  if (h.wind === null || h.gust === null)
    checks.push({ why: "noSurface", level: "caution" });
  if (p.aloftCheckM > 0 && !aloft)
    checks.push({ why: "noAloft", level: "caution" });
  if (!kp) checks.push({ why: "noKp", level: "caution" });
  return {
    verdict: checks.reduce<Verdict>((a, c) => worse(a, c.level), "go"),
    checks,
  };
}

/** The hour of `hours` that holds `t` (unix s), or the first. */
export function hourAt(hours: Hour[], t: number): Hour | null {
  if (!hours.length) return null;
  let best = hours[0];
  for (const h of hours) if (h.t <= t) best = h;
  return best;
}

export const VERDICT_COLOR: Record<Verdict, string> = {
  go: "#22c55e",
  caution: "#f59e0b",
  nogo: "#ef4444",
};
