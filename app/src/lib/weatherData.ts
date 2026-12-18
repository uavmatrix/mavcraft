// Weather data for the maps and the briefing, from the core: the radar's
// frames and which one is shown, the wind field for what the map shows, and
// briefings per point. Every window keeps its own copy (pop-outs too), with
// the core caching the answers so a second window costs no request.
import { create } from "zustand";
import { core, inTauri } from "./core";
import { live } from "./store";
import { autoLevel, nexradFrames, validTileUrl, useWeatherPrefs, type BriefSite, type Briefing, type Level, type RadarFrame, type WeatherPrefs, type WindGrid } from "./weather";

interface RadarState {
  frames: RadarFrame[];
  /** The frame shown (index into frames). */
  at: number;
  /** Looping through the frames. */
  playing: boolean;
  error: string | null;
  loading: boolean;
}

export const useRadar = create<RadarState>(() => ({ frames: [], at: 0, playing: true, error: null, loading: false }));

interface WindState {
  grid: WindGrid | null;
  error: string | null;
  loading: boolean;
  /** The level the field is for (auto resolved). */
  level: Level;
}

export const useWind = create<WindState>(() => ({ grid: null, error: null, loading: false, level: "10m" }));

const errText = (e: unknown) => String((e as { detail?: string })?.detail ?? (e as Error)?.message ?? e);

// ---------------------------------------------------------------- radar

let radarTimer = 0;
let loopTimer = 0;
let radarUsers = 0;

let radarSeq = 0;

async function loadRadar() {
  // A slower answer for a source the user has since left is dropped.
  const my = ++radarSeq;
  const p = useWeatherPrefs.getState();
  if (p.radarSource === "nexrad") {
    useRadar.setState((s) => ({ frames: nexradFrames(Date.now()), error: null, loading: false, at: s.playing ? s.at : 10 }));
    return;
  }
  if (p.radarSource === "custom") {
    useRadar.setState({ frames: validTileUrl(p.radarUrl) ? [{ t: Math.floor(Date.now() / 1000), url: p.radarUrl }] : [], error: validTileUrl(p.radarUrl) ? null : "url", loading: false, at: 0 });
    return;
  }
  if (!inTauri) return;
  useRadar.setState({ loading: true });
  try {
    const frames = await core.weatherRadar();
    if (my !== radarSeq) return;
    useRadar.setState((s) => ({ frames, error: null, loading: false, at: s.playing ? Math.min(s.at, frames.length - 1) : frames.length - 1 }));
  } catch (e) {
    if (my === radarSeq) useRadar.setState({ error: errText(e), loading: false });
  }
}

function tick() {
  const s = useRadar.getState();
  const p = useWeatherPrefs.getState();
  if (!s.playing || !p.radarLoop || s.frames.length < 2) {
    if (s.frames.length && s.at !== s.frames.length - 1 && (!p.radarLoop || s.frames.length < 2)) useRadar.setState({ at: s.frames.length - 1 });
    loopTimer = window.setTimeout(tick, 700);
    return;
  }
  const next = (s.at + 1) % s.frames.length;
  useRadar.setState({ at: next });
  // A longer look at the newest image before starting over.
  loopTimer = window.setTimeout(tick, next === s.frames.length - 1 ? 2000 : 600);
}

/** Start (or keep) the radar for one map; the returned function lets go of it. */
export function useRadarFeed(): () => void {
  radarUsers++;
  if (radarUsers === 1) {
    // Not now: NEXRAD and custom frames are published at once, and the map
    // asking for the feed would be told before it holds its release function.
    window.setTimeout(() => radarUsers && void loadRadar(), 0);
    radarTimer = window.setInterval(() => void loadRadar(), 5 * 60_000);
    loopTimer = window.setTimeout(tick, 600);
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    radarUsers--;
    if (radarUsers === 0) {
      clearInterval(radarTimer);
      clearTimeout(loopTimer);
    }
  };
}

/** Pick a frame by hand (stops the loop). */
export function showFrame(i: number) {
  const n = useRadar.getState().frames.length;
  if (n) useRadar.setState({ at: Math.max(0, Math.min(n - 1, i)), playing: false });
}

export function toggleRadarPlay() {
  useRadar.setState((s) => ({ playing: !s.playing }));
}

// The source changed: new frames now.
useWeatherPrefs.subscribe((p, prev) => {
  if (radarUsers && (p.radarSource !== prev.radarSource || p.radarUrl !== prev.radarUrl)) void loadRadar();
});

// ---------------------------------------------------------------- wind

/** The level the wind field shows with these settings (auto: the one nearest the vehicle). */
export function windLevel(p: WeatherPrefs = useWeatherPrefs.getState()): Level {
  const t = live.t?.has_position ? live.t : null;
  return p.windLevel === "auto" ? autoLevel(t ? t.alt_rel : 0, t ? t.alt_msl : null) : p.windLevel;
}

let windSeq = 0;
/** Fetch the wind field for an area ([s, w, n, e]); the core caches it per snapped grid. */
export async function loadWind(bbox: [number, number, number, number], density: number) {
  const level = windLevel();
  const my = ++windSeq;
  if (!inTauri) {
    useWind.setState({ level });
    return;
  }
  useWind.setState({ loading: true, level });
  try {
    const grid = await core.weatherWind(bbox, level, density);
    if (my === windSeq) useWind.setState({ grid, error: null, loading: false });
  } catch (e) {
    if (my === windSeq) useWind.setState({ error: errText(e), loading: false });
  }
}

/** Browser preview and tests: show this grid and these radar frames. */
export function setWeatherPreview(grid: WindGrid | null, frames?: RadarFrame[]) {
  if (grid) useWind.setState({ grid, error: null, loading: false, level: grid.level });
  if (frames) useRadar.setState({ frames, at: frames.length - 1, error: null });
}

// ---------------------------------------------------------------- briefings

export interface BriefEntry {
  data: Briefing | null;
  error: string | null;
  loading: boolean;
  /** When it was fetched, ms. */
  at: number;
}

export const useBriefs = create<{ byKey: Record<string, BriefEntry> }>(() => ({ byKey: {} }));

export const briefKey = (lat: number, lon: number) => `${lat.toFixed(2)},${lon.toFixed(2)}`;
const REFRESH_MS = 10 * 60_000;
let previewBrief: ((lat: number, lon: number) => Briefing) | null = null;

/** Browser preview and tests: answer briefings with this. */
export function setBriefPreview(f: ((lat: number, lon: number) => Briefing) | null) {
  previewBrief = f;
  useBriefs.setState({ byKey: {} });
}

/** The briefing for a point, fetched when missing or older than 10 minutes (or with `force`). */
export async function loadBrief(lat: number, lon: number, force = false): Promise<void> {
  const k = briefKey(lat, lon);
  const had = useBriefs.getState().byKey[k];
  if (had && (had.loading || (!force && Date.now() - had.at < REFRESH_MS))) return;
  const blank: BriefEntry = { data: null, error: null, loading: false, at: Date.now() };
  const put = (e: Partial<BriefEntry>) => useBriefs.setState((s) => ({ byKey: { ...s.byKey, [k]: Object.assign({}, blank, s.byKey[k], e) } }));
  if (previewBrief) {
    put({ data: previewBrief(lat, lon), loading: false, at: Date.now(), error: null });
    return;
  }
  if (!inTauri) return;
  put({ loading: true });
  try {
    put({ data: await core.weatherBrief(lat, lon), error: null, loading: false, at: Date.now() });
  } catch (e) {
    put({ error: errText(e), loading: false, at: Date.now() });
  }
}

// ---------------------------------------------------------------- briefing card

/** The full briefing card: open for a point (map right-click, gadget, drawer), or closed. */
export const useBriefCard = create<{ at: { lat: number; lon: number; label?: string } | null }>(() => ({ at: null }));

export function openBrief(lat: number, lon: number, label?: string) {
  useBriefCard.setState({ at: { lat, lon, label } });
  void loadBrief(lat, lon);
}

/** Where the briefing gadget reports for, falling back home → vehicle → map centre. */
export function briefSiteOf(site: BriefSite): { lat: number; lon: number; site: BriefSite } | null {
  const t = live.t;
  const home = t?.has_home && (t.home_lat || t.home_lon) ? { lat: t.home_lat, lon: t.home_lon, site: "home" as const } : null;
  const veh = t?.has_position ? { lat: t.lat, lon: t.lon, site: "vehicle" as const } : null;
  const c = live.mapCenter;
  const map = c ? { lat: c[0], lon: c[1], site: "map" as const } : null;
  const order = site === "home" ? [home, veh, map] : site === "vehicle" ? [veh, home, map] : [map, veh, home];
  return order.find((x) => x) ?? null;
}
