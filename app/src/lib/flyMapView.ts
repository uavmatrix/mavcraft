// The Fly map's view, kept while the user is on another page (Plan, Setup,
// Params, Tools), so coming back shows the map exactly as it was left: same
// centre, zoom and follow state in 2D, same camera in 3D, with no animation
// and no "centre on the vehicle" jump. The main window's view lives in memory
// only: a restart starts the usual way, on the vehicle. The map window's is
// also kept in local storage, so closing and opening that window again (it is
// a new page each time) finds it where it was.

import type { MissionItem } from "./core";
import { isRoutePoint } from "./mission";

export interface View2D {
  center: [number, number];
  zoom: number;
  /** The map's own "follow the active vehicle". */
  follow: boolean;
  /** How far the first-fix centring got ("", "est" or "fix"). */
  centered: "" | "est" | "fix";
  /** The whole fleet was framed once already. */
  fleetFitted: boolean;
}

export interface View3D {
  /** Free camera: where it is in the world (ECEF metres) and where it points. */
  position: [number, number, number];
  heading: number;
  pitch: number;
  roll: number;
  /** Follow camera: angle and distance from the vehicle. */
  follow: { heading: number; pitch: number; range: number } | null;
  /** areaRev() when this was saved: a newer area (looked at on the Plan map) moves the camera there. */
  areaRev?: number;
}

/** Keyed by where the map lives: the main window or the map pop-out window. */
const views2d = new Map<string, View2D>();
const views3d = new Map<string, View3D>();

export const viewKey = (windowed: boolean) => (windowed ? "window" : "main");

/** Kept across window openings: the map window only. */
const kept = (key: string) => key === "window";
const STORE = "mavcraft.mapWindowView.";

function load<T>(kind: "2d" | "3d", key: string): T | null {
  if (!kept(key)) return null;
  try {
    const raw = localStorage.getItem(STORE + kind);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function store(kind: "2d" | "3d", key: string, v: unknown) {
  if (!kept(key)) return;
  try {
    if (v) localStorage.setItem(STORE + kind, JSON.stringify(v));
    else localStorage.removeItem(STORE + kind);
  } catch {
    /* no storage: memory only */
  }
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const valid2d = (v: View2D | null): v is View2D =>
  !!v &&
  Array.isArray(v.center) &&
  v.center.length === 2 &&
  v.center.every(num) &&
  num(v.zoom) &&
  typeof v.follow === "boolean" &&
  (v.centered === "" || v.centered === "est" || v.centered === "fix") &&
  typeof v.fleetFitted === "boolean";
const validFollow = (f: View3D["follow"]) => f === null || (typeof f === "object" && num(f.heading) && num(f.pitch) && num(f.range));
const valid3d = (v: View3D | null): v is View3D =>
  !!v && Array.isArray(v.position) && v.position.length === 3 && v.position.every(num) && [v.heading, v.pitch, v.roll].every(num) && validFollow(v.follow) && (v.areaRev === undefined || num(v.areaRev));

export const saved2d = (key: string): View2D | null => {
  const v = views2d.get(key) ?? load<View2D>("2d", key);
  return valid2d(v) ? v : null;
};
export const save2d = (key: string, v: View2D) => {
  views2d.set(key, v);
  store("2d", key, v);
};
export const saved3d = (key: string): View3D | null => {
  let v = views3d.get(key) ?? null;
  if (!v) {
    // From an earlier page: its area counts (areaRev) mean nothing in this one.
    const stored = load<View3D>("3d", key);
    v = stored && typeof stored === "object" ? { ...stored, areaRev: undefined } : null;
  }
  return valid3d(v) ? v : null;
};
export const save3d = (key: string, v: View3D | null) => {
  if (v) views3d.set(key, v);
  else views3d.delete(key);
  store("3d", key, v);
};

/**
 * Run `save` when the page goes away too: closing the map window ends its
 * page without unmounting the map, so a save in an effect's cleanup alone
 * would never run there. Returns the cleanup that stops listening.
 */
export function saveOnClose(save: () => void): () => void {
  window.addEventListener("pagehide", save);
  return () => window.removeEventListener("pagehide", save);
}

/** Forget everything (tests). */
export function resetFlyMapViews() {
  views2d.clear();
  views3d.clear();
  try {
    localStorage.removeItem(STORE + "2d");
    localStorage.removeItem(STORE + "3d");
  } catch {
    /* none */
  }
  areas.clear();
  revs.clear();
}

/**
 * Where the user last looked, on any map of a window (Fly or Plan, 2D or 3D),
 * so the Plan map opens over the same area the Fly map was showing and the
 * other way round when there's nothing better to show. Memory only.
 */
export interface Area {
  center: [number, number];
  /** Web map zoom (3D views convert their camera distance to one). */
  zoom: number;
  /** As View2D.centered: whether the vehicle was centred on once already. */
  centered: "" | "est" | "fix";
}

/** Opening over the area last looked at, the map has shown the vehicles only if they were there to be shown. */
export const framed = (a: Area) => a.centered !== "";

/**
 * How far the first centring gets with what is known now, or null when the map
 * stays where it is: once on the first real GPS fix (2D or better), and before
 * that once on the last known spot.
 */
export function centresOn(centered: Area["centered"], live: boolean, gpsFix: number): "est" | "fix" | null {
  if (centered === "fix") return null;
  if (live) return gpsFix >= 2 ? "fix" : null;
  return centered === "" ? "est" : null;
}

/** Whether a point of the plan is on screen: the user is working on it. Home, the first row, isn't one. */
export const planInView = (mission: MissionItem[], view: { contains(p: [number, number]): boolean }) => mission.some((it, i) => i > 0 && isRoutePoint(it) && view.contains([it.x, it.y]));

const areas = new Map<string, Area>();
const revs = new Map<string, number>();

export const lastArea = (key: string) => areas.get(key) ?? null;
export function setArea(key: string, a: Area) {
  const was = areas.get(key);
  areas.set(key, a);
  // A map opening over the area (its zoom rounded, say) hasn't moved it.
  if (!was || !sameArea(was, a)) revs.set(key, (revs.get(key) ?? 0) + 1);
}
/** About the same view: zoom within half a step, centres within ~50 screen pixels. */
function sameArea(a: Area, b: Area): boolean {
  if (Math.abs(a.zoom - b.zoom) >= 0.5) return false;
  const k = Math.cos((a.center[0] * Math.PI) / 180);
  const m = Math.hypot(a.center[0] - b.center[0], (a.center[1] - b.center[1]) * k) * 111320;
  return m < 50 * metresPerPx(Math.min(a.zoom, b.zoom), a.center[0]);
}
/** Counts the times the area for `key` really moved, to tell whether it changed since a view was saved. */
export const areaRev = (key: string) => revs.get(key) ?? 0;

/** Metres per screen pixel of a web map at `zoom` and latitude `lat`. */
const metresPerPx = (zoom: number, lat: number) => (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;

/** Camera distance (m) at which a view `heightPx` tall with vertical field of view `fovY` (radians) shows what a 2D map shows at `zoom`. */
export function rangeForZoom(zoom: number, lat: number, heightPx: number, fovY: number): number {
  return (metresPerPx(zoom, lat) * heightPx) / (2 * Math.tan(fovY / 2));
}

/** The web map zoom that shows about what a camera `range` metres away shows (inverse of rangeForZoom). */
export function zoomForRange(range: number, lat: number, heightPx: number, fovY: number): number {
  const mpp = (2 * range * Math.tan(fovY / 2)) / heightPx;
  return Math.log2((156543.03392 * Math.cos((lat * Math.PI) / 180)) / mpp);
}

/** The latitude a web map ends at. */
const MAX_LAT = 85.0511287798066;

/** Room to leave at each side of a map (left and right, or top and bottom), px: as asked, but never more than half the map. */
export function fitPadding(sizePx: number, before: number, after: number): [number, number] {
  const k = Math.min(1, sizePx / 2 / (before + after));
  return [before * k, after * k];
}

/** What a web map `widthPx` by `heightPx` large shows around a place at `zoom`. */
export function boundsAround(lat: number, lon: number, zoom: number, widthPx: number, heightPx: number): { north: number; south: number; east: number; west: number } {
  // The 3D globe goes on past where a web map ends.
  const at = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const m = metresPerPx(zoom, at) / 2;
  const dLat = (m * heightPx) / 111_320;
  const dLon = (m * widthPx) / (111_320 * Math.max(0.01, Math.cos((at * Math.PI) / 180)));
  return { north: Math.min(MAX_LAT, at + dLat), south: Math.max(-MAX_LAT, at - dLat), east: Math.min(180, lon + dLon), west: Math.max(-180, lon - dLon) };
}
