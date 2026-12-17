// The Fly map's view, kept while the user is on another page (Plan, Setup,
// Params, Tools), so coming back shows the map exactly as it was left: same
// centre, zoom and follow state in 2D, same camera in 3D, with no animation
// and no "centre on the vehicle" jump. Lives in memory only; a restart
// starts the usual way, on the vehicle.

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

export const saved2d = (key: string) => views2d.get(key) ?? null;
export const save2d = (key: string, v: View2D) => void views2d.set(key, v);
export const saved3d = (key: string) => views3d.get(key) ?? null;
export const save3d = (key: string, v: View3D | null) => void (v ? views3d.set(key, v) : views3d.delete(key));

/** Forget everything (tests). */
export function resetFlyMapViews() {
  views2d.clear();
  views3d.clear();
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
