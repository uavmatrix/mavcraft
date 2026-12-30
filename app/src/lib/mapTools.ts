// The Fly map's right-click tools: the open menu, points of interest, the
// distance measure, camera footprints and the fence ring, plus sending map
// commands (fly to, point camera, set home ...) to the right vehicles.
import { onSavedElsewhere } from "./prefs";
import { create } from "zustand";
import i18n from "../i18n";
import { fmtCoord } from "./coords";
import { core, type FleetVehicle } from "./core";
import { openPreview, runPlan, runPlanQuiet, useFleet, vehicleName } from "./fleet";
import { formationWingmen } from "./formation";
import { MAX_ORBIT_RADIUS, MIN_ORBIT_RADIUS, planAction, type ActionKind, type PlanOptions } from "./fleetPlan";
import { holdsPlan, saysNoMission, usePlanOnVehicle } from "./planOnVehicle";
import { guarded } from "./safety";
import { live, useApp } from "./store";

const t = i18n.t.bind(i18n);

export interface Poi {
  id: string;
  lat: number;
  lon: number;
  name: string;
}

/** A ground footprint left by a picture (corners, lat/lon). */
export type Footprint = [number, number][];

export interface MapMenuAt {
  x: number;
  y: number;
  lat: number;
  lon: number;
  /** The 3D map: height of the clicked ground or roof above sea level (m). */
  amsl?: number | null;
  /** Found from a spot in the video (lib/videoPoint.ts): how sure, and how far. */
  video?: { spread: number | null; dist: number } | null;
  /** Right-clicked a mission item's marker: its row in the mission, for the waypoint menu. */
  wp?: number;
}

/** The last spot found from a video, drawn on every map until removed. */
export interface VideoSpot {
  lat: number;
  lon: number;
  /** Ground height there, m above sea level. */
  amsl: number;
  /** Metres the point moves for 1° of gimbal error; null when unknown. */
  spread: number | null;
  /** Distance from the vehicle when found, m. */
  dist: number;
  sysid: number;
  /** When it was found (ms since 1970). */
  at: number;
}

/** A spot older than this is not shown again after a restart, ms. */
export const VIDEO_SPOT_KEEP_MS = 60 * 60 * 1000;

export type CoordsFor = "flyTo" | "roi";

interface Persisted {
  pois: Poi[];
  /** Show the camera footprint under the vehicle and one per picture. */
  footprint: boolean;
  /** Camera field of view, degrees (horizontal, vertical). */
  hfov: number;
  vfov: number;
  /** Show the fence radius around home. */
  fence: boolean;
  /** Orbit here: the last radius (m), speed (m/s) and direction used. */
  orbitRadius: number;
  orbitSpeed: number;
  orbitCw: boolean;
  /** Kept with the rest so every window's maps show it. */
  videoSpot: VideoSpot | null;
}

interface MapTools extends Persisted {
  menu: MapMenuAt | null;
  /** Measuring from this point while set; the line follows the mouse. */
  measureFrom: [number, number] | null;
  /** The next click on the Fly map points the camera there (payload panel). */
  roiPick: boolean;
  /** A coordinates dialog (Fly To / Point Camera at coordinates). */
  coords: { kind: CoordsFor; lat: number; lon: number } | null;
  /** The POI name dialog, for a new point. */
  poiAt: { lat: number; lon: number } | null;
  /** The Orbit here card: the centre, and where on screen it was asked for. The
   * map draws the circle (radius from `orbitRadius`) with a handle to drag. */
  orbitAt: { lat: number; lon: number; x: number; y: number } | null;
  footprints: Footprint[];
  set: (p: Partial<MapTools>) => void;
}

const KEY = "mavcraft.mapTools";
const DEFAULTS: Persisted = { pois: [], footprint: false, hfov: 73.7, vfov: 53.1, fence: false, orbitRadius: 30, orbitSpeed: 5, orbitCw: true, videoSpot: null };
const PERSISTED = Object.keys(DEFAULTS) as (keyof Persisted)[];

function load(): Persisted {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const p = { ...DEFAULTS, ...(JSON.parse(raw) as Partial<Persisted>) };
      if (p.videoSpot && !(Date.now() - p.videoSpot.at < VIDEO_SPOT_KEEP_MS)) p.videoSpot = null;
      return p;
    }
  } catch {
    // ignore: defaults
  }
  return DEFAULTS;
}

export const useMapTools = create<MapTools>((set, get) => ({
  ...load(),
  menu: null,
  measureFrom: null,
  roiPick: false,
  coords: null,
  poiAt: null,
  orbitAt: null,
  footprints: [],
  set: (p) => {
    set(p);
    if (PERSISTED.some((k) => k in p)) {
      const s = get();
      try {
        localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(PERSISTED.map((k) => [k, s[k]]))));
      } catch {
        // storage full or unavailable: keep in memory
      }
    }
  },
}));

// POIs, the footprint and the fence ring are the same in the main and map windows.
onSavedElsewhere(KEY, () => useMapTools.setState(load()));

// ------------------------------------------------------------------ coordinates

export function fmtLatLon(lat: number, lon: number) {
  return `${lat.toFixed(7)}, ${lon.toFixed(7)}`;
}

export function fmtDms(lat: number, lon: number) {
  return fmtCoord(lat, lon, "dms");
}

/**
 * Read a typed position: "59.91, 10.75", "59.91 10.75", or degrees, minutes
 * and seconds such as `59°54'42.5"N 10°45'03.2"E`. Null when it isn't one.
 */
export function parseLatLon(text: string): { lat: number; lon: number } | null {
  const s = text.trim();
  const dmsRe = /(\d+(?:\.\d+)?)\s*°\s*(?:(\d+(?:\.\d+)?)\s*['′]\s*)?(?:(\d+(?:\.\d+)?)\s*["″]\s*)?([NSEW])/gi;
  const parts = [...s.matchAll(dmsRe)];
  if (parts.length === 2) {
    const val = (m: RegExpMatchArray) => (Number(m[1]) + Number(m[2] ?? 0) / 60 + Number(m[3] ?? 0) / 3600) * (/[SW]/i.test(m[4]) ? -1 : 1);
    const a = parts[0][4].toUpperCase();
    const lat = /[NS]/.test(a) ? val(parts[0]) : val(parts[1]);
    const lon = /[NS]/.test(a) ? val(parts[1]) : val(parts[0]);
    return valid(lat, lon);
  }
  const nums = s.split(/[\s,;]+/).filter(Boolean).map(Number);
  if (nums.length !== 2 || nums.some((n) => !Number.isFinite(n))) return null;
  return valid(nums[0], nums[1]);
}

function valid(lat: number, lon: number) {
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    useApp.getState().toast("ok", t("mapMenu.copied", { text }));
  } catch {
    useApp.getState().toast("error", t("mapMenu.copyFailed"));
  }
}

// ------------------------------------------------------------------ measuring

/** Great-circle distance (m) and initial bearing (degrees) from a to b. */
export function distBearing(a: [number, number], b: [number, number]) {
  const r = 6371000;
  const p1 = (a[0] * Math.PI) / 180;
  const p2 = (b[0] * Math.PI) / 180;
  const dp = p2 - p1;
  const dl = ((b[1] - a[1]) * Math.PI) / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  const dist = 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  const brg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return { dist, brg };
}

// ------------------------------------------------------------------ camera footprint

/**
 * The ground rectangle a downward camera sees from `alt` m with the given
 * field of view, turned to `heading` (degrees). Corners as [lat, lon].
 */
export function footprint(lat: number, lon: number, alt: number, heading: number, hfov: number, vfov: number): Footprint {
  const a = Math.max(0, alt);
  const hw = a * Math.tan(((hfov / 2) * Math.PI) / 180);
  const hh = a * Math.tan(((vfov / 2) * Math.PI) / 180);
  const h = (heading * Math.PI) / 180;
  const mLat = 111320;
  const mLon = 111320 * Math.cos((lat * Math.PI) / 180);
  // Forward is the picture's height, right is its width.
  return [
    [hh, -hw],
    [hh, hw],
    [-hh, hw],
    [-hh, -hw],
  ].map(([f, r]) => {
    const n = f * Math.cos(h) - r * Math.sin(h);
    const e = f * Math.sin(h) + r * Math.cos(h);
    return [lat + n / mLat, lon + e / mLon] as [number, number];
  });
}

/** The footprint left for a picture just asked of the active vehicle, until the vehicle reports that picture. */
let asked: { f: string; sysid: number; at: number } | null = null;
/** When the active vehicle last reported a picture: with several asked at once, that can be before the last has answered. */
let reported: { sysid: number; at: number } | null = null;
/** How long after asking a report can be of that picture, ms. */
const REPORT_MS = 5_000;

/**
 * Leave the footprint of a picture the active vehicle reported. It takes the
 * place of the one left when the picture was asked for: the vehicle knows where
 * it was taken. The Plan map and the map window both see it: that is one footprint.
 */
export function addFootprint(f: Footprint) {
  const s = useMapTools.getState();
  const was = asked && asked.sysid === live.t?.sysid && Date.now() - asked.at < REPORT_MS ? asked.f : null;
  asked = null;
  if (live.t?.sysid) reported = { sysid: live.t.sysid, at: Date.now() };
  const others = was === null ? s.footprints : s.footprints.filter((o) => String(o) !== was);
  const known = others.slice(-5).some((o) => String(o) === String(f));
  if (known && others.length === s.footprints.length) return;
  s.set({ footprints: known ? others : [...others, f].slice(-500) });
}

/**
 * Tells the pictures a vehicle reports apart: whether `img`, the number of the
 * last one reported (null: none yet), is of a picture taken since the last call.
 * The first call for a vehicle, or after `reset`, only notes what is there.
 */
export function pictureWatch() {
  let seen: { sysid: number; img: number | null } | null = null;
  return {
    reset: () => void (seen = null),
    isNew(sysid: number, img: number | null): boolean {
      const first = seen?.sysid !== sysid;
      const was = seen?.img;
      seen = { sysid, img };
      return !first && img !== null && img !== was;
    },
  };
}

/** Leave a footprint under each vehicle that took a picture, where it was when it was asked for one. */
export function stampFootprints(at: Pick<FleetVehicle, "sysid" | "lat" | "lon" | "alt_rel" | "heading" | "has_position">[]) {
  const s = useMapTools.getState();
  const seen = at.filter((v) => v.has_position);
  if (!seen.length || !s.footprint) return;
  const left = seen.map((v) => footprint(v.lat, v.lon, v.alt_rel, v.heading, s.hfov, s.vfov));
  const i = seen.findIndex((v) => v.sysid === live.t?.sysid);
  if (i >= 0) asked = { f: String(left[i]), sysid: seen[i].sysid, at: Date.now() };
  s.set({ footprints: [...s.footprints, ...left].slice(-500) });
}

// ------------------------------------------------------------------ fence

/** The fence radius in metres from the vehicle's parameters, if it has one. */
export function fenceRadius(params: Record<string, { value: number }>): number | null {
  const ap = params.FENCE_RADIUS?.value;
  const enabled = params.FENCE_ENABLE?.value;
  const type = params.FENCE_TYPE?.value;
  if (ap !== undefined && ap > 0 && (type === undefined || (type & 2) !== 0) && enabled !== 0) return ap;
  const px4 = params.GF_MAX_HOR_DIST?.value;
  if (px4 !== undefined && px4 > 0) return px4;
  return null;
}

// ------------------------------------------------------------------ points of interest

export function addPoi(lat: number, lon: number, name: string) {
  const s = useMapTools.getState();
  const n = name.trim() || t("mapMenu.poi.default", { n: s.pois.length + 1 });
  s.set({ pois: [...s.pois, { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, lat, lon, name: n }] });
}

export function deletePoi(id: string) {
  const s = useMapTools.getState();
  s.set({ pois: s.pois.filter((p) => p.id !== id) });
}

/** The POI closest to a point within `maxM` metres. */
export function nearestPoi(lat: number, lon: number, maxM = Infinity) {
  let best: Poi | null = null;
  let bestD = maxM;
  for (const p of useMapTools.getState().pois) {
    const d = distBearing([lat, lon], [p.lat, p.lon]).dist;
    if (d <= bestD) {
      best = p;
      bestD = d;
    }
  }
  return best;
}

export async function savePois() {
  const pois = useMapTools.getState().pois;
  const doc = { type: "pois", version: 1, pois: pois.map(({ lat, lon, name }) => ({ lat, lon, name })) };
  await core.jsonSave("points-of-interest.json", JSON.stringify(doc, null, 2)).catch((e) => useApp.getState().toast("error", String(e)));
}

/** Read POIs from a file's text: this app's format, or a plain list of {lat, lon, name}. */
export function parsePois(text: string): Omit<Poi, "id">[] | null {
  try {
    const doc = JSON.parse(text) as unknown;
    const list = Array.isArray(doc) ? doc : (doc as { pois?: unknown })?.pois;
    if (!Array.isArray(list)) return null;
    const out: Omit<Poi, "id">[] = [];
    for (const p of list as Record<string, unknown>[]) {
      const lat = Number(p.lat);
      const lon = Number(p.lon ?? p.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !valid(lat, lon)) continue;
      out.push({ lat, lon, name: String(p.name ?? p.tag ?? "") });
    }
    return out;
  } catch {
    return null;
  }
}

export async function loadPois() {
  const text = await core.jsonOpen().catch(() => null);
  if (!text) return;
  const list = parsePois(text);
  if (!list) {
    useApp.getState().toast("error", t("mapMenu.poi.badFile"));
    return;
  }
  for (const p of list) addPoi(p.lat, p.lon, p.name);
  useApp.getState().toast("ok", t("mapMenu.poi.loaded", { count: list.length }));
}

// ------------------------------------------------------------------ commands

/**
 * Who a map command goes to: the selected vehicles when a fleet is shown and
 * some are selected, otherwise the active vehicle.
 */
export function mapTargets(): number[] {
  const f = useFleet.getState();
  const present = f.vehicles.map((v) => v.sysid);
  if (f.vehicles.length >= 2) {
    const sel = f.selection.filter((s) => present.includes(s));
    if (sel.length) return sel;
  }
  const active = f.vehicles.find((v) => v.active)?.sysid ?? live.t?.sysid;
  return active && present.includes(active) ? [active] : [];
}

/**
 * Jump to row `seq` of the plan on screen, on vehicles that hold exactly this
 * plan: with changes that aren't written, the vehicle's own item `seq` is
 * another place.
 */
export function jumpToRow(seq: number) {
  const to = mapTargets();
  const { synced } = usePlanOnVehicle.getState();
  const { mission, toast } = useApp.getState();
  const vehicles = useFleet.getState().vehicles;
  const holds = (s: number) => holdsPlan(synced, s, mission, saysNoMission(vehicles.find((v) => v.sysid === s)));
  if (!to.every(holds)) return toast("info", t("wpMenu.writeFirst"));
  mapCommand("missionCurrent", { seq }, false, to);
}

/**
 * Send a map command. Anything that moves an armed vehicle, and anything sent
 * to several vehicles that moves them, opens the per-vehicle preview with its
 * slide; the rest is sent at once and reported in a toast. `to` fixes the
 * vehicles (taken before an await); otherwise the map's targets now.
 */
export function mapCommand(kind: ActionKind, opts: PlanOptions, preview = false, to?: number[]) {
  const targets = to ?? mapTargets();
  const s = useApp.getState();
  if (!targets.length) {
    s.toast("info", t("mapMenu.noVehicle"));
    return;
  }
  const vs = useFleet.getState().vehicles.filter((v) => targets.includes(v.sysid));
  const plan = planAction(kind, vs, { wingmen: formationWingmen(vehicleName), ...opts });
  if (preview || plan.risky) {
    // Confirming the preview is a new aim of its own.
    openPreview(kind, targets, { ...opts, aims: undefined }, "map");
    return;
  }
  if (plan.sends === 0) {
    const r = plan.rows.find((x) => x.skip);
    s.toast("info", r?.skip ? t(r.skip.key, { ...r.skip.vars }) : t("fleet.preview.nothing"));
    return;
  }
  if (kind === "triggerCamera") {
    const sent = Date.now();
    void runPlanQuiet(plan).then((took) => stampFootprints(vs.filter((v) => took.includes(v.sysid) && !(reported?.sysid === v.sysid && reported.at >= sent))));
  } else void runPlan(plan, true);
}

/** Ground height at a point, or null when the map doesn't know it within 2 s. */
async function groundSoon(lat: number, lon: number): Promise<number | null> {
  const { groundElevation } = await import("./offline");
  return Promise.race([groundElevation(lat, lon).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 2000))]);
}

/**
 * Point the camera at the ground at a map point. The height above home is the
 * map's ground there less the map's ground at home, so an offset between the
 * map and the vehicle's sea level doesn't tilt the camera. Without elevation
 * data it aims at home's height, and the preview says so.
 *
 * The lookup can take 2 s. If the pilot aims the camera elsewhere or stops
 * pointing meanwhile, that stands and the late aim is dropped. The core keeps
 * track, because the joystick and the other windows aim it too.
 */
export async function mapRoiCommand(point: { lat: number; lon: number }) {
  // The vehicles the menu showed, as for mapHomeCommand.
  const targets = mapTargets();
  const aims = core.aimBegin(targets);
  const vs = useFleet.getState().vehicles.filter((v) => targets.includes(v.sysid) && v.has_home);
  const [there, ...homes] = await Promise.all([groundSoon(point.lat, point.lon), ...vs.map((v) => groundSoon(v.home_lat, v.home_lon))]);
  const aimAlts: Record<number, number> = {};
  vs.forEach((v, i) => {
    const home = homes[i];
    if (there !== null && home !== null) aimAlts[v.sysid] = Math.round((there - home) * 10) / 10;
  });
  const [begun, latest] = [await aims, await core.latestAims(targets)];
  const still = targets.filter((_, i) => latest[i] === begun[i]);
  if (targets.length && !still.length) return;
  mapCommand("roi", { point, aimAlts, aims: Object.fromEntries(targets.map((s, i) => [s, begun[i]])) }, false, still);
}

/**
 * Set home or the EKF origin at a map point, at the ground height there (as a
 * home the vehicle sets itself is where it stands). Without elevation data
 * the core keeps home's altitude.
 */
export async function mapHomeCommand(kind: "setHome" | "setOrigin", point: { lat: number; lon: number }) {
  // The vehicles the menu showed: a selection changed during the lookup
  // doesn't change who gets it.
  const targets = mapTargets();
  const ground = await groundSoon(point.lat, point.lon);
  mapCommand(kind, { point, pointAlt: ground === null ? null : Math.round(ground * 10) / 10 }, false, targets);
}

// ------------------------------------------------------------------ orbit

export const clampRadius = (r: number) => Math.round(Math.min(MAX_ORBIT_RADIUS, Math.max(MIN_ORBIT_RADIUS, r)));

/** The point `dist` m from (lat, lon) towards `brg` degrees. */
export function destination(lat: number, lon: number, dist: number, brg: number): [number, number] {
  const r = 6371000;
  const d = dist / r;
  const b = (brg * Math.PI) / 180;
  const p1 = (lat * Math.PI) / 180;
  const l1 = (lon * Math.PI) / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [(p2 * 180) / Math.PI, ((((l2 * 180) / Math.PI + 540) % 360) - 180)];
}

/** Send the orbit from the Orbit here card: the preview with its slide comes first. */
export function sendOrbit(alt: number | null) {
  const s = useMapTools.getState();
  const at = s.orbitAt;
  if (!at) return;
  s.set({ orbitAt: null });
  mapCommand("orbit", { point: { lat: at.lat, lon: at.lon }, flyAlt: alt, orbit: { radius: clampRadius(s.orbitRadius), clockwise: s.orbitCw, speed: s.orbitSpeed } }, true);
}

/**
 * A running orbit's circle was dragged to a new radius: ask (the vehicle is
 * armed), then change only the radius. Returns false when the operator says no.
 */
export async function adjustOrbit(sysid: number, radius: number): Promise<boolean> {
  const f = useFleet.getState();
  const o = f.orbits[sysid];
  const v = f.vehicles.find((x) => x.sysid === sysid);
  if (!o || !v) return false;
  const r = clampRadius(radius);
  const plan = planAction("orbit", [v], { point: { lat: o.lat, lon: o.lon }, flyAlt: o.alt, orbit: { radius: r, clockwise: o.clockwise, speed: o.speed, adjust: true } });
  if (!plan.sends) return false;
  // Ask by this vehicle's own armed state, not the active vehicle's.
  return guarded({ kind: "orbit", radius: r }, v.armed, () => runPlan(plan, true));
}
