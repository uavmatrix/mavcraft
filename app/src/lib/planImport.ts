// Bringing shapes and missions from files into the planner: KML/KMZ/shapefile
// shapes become waypoints, a polygon for another tool (survey, fence) or a map
// overlay; QGC .plan, .waypoints and Mission Planner .mission files become the mission, with any fence
// and rally points handed to whatever owns them.
//
// Survey and fence register themselves here (registerImportTarget, planSinks)
// so this file doesn't depend on them.
import { create } from "zustand";
import type { GeoFeature, LatLon, MissionItem, PlanFence, RallyPoint } from "./core";
import { distanceM } from "./geo";
import { homeItem } from "./homeItem";
import { newWaypoint, renumber } from "./mission";
import { withPlannerDefaults } from "./planner";

// ------------------------------------------------------------ targets

/** Something an imported polygon or line can be handed to, e.g. "use as survey area". */
export interface ImportTarget {
  id: string;
  /** i18n key of the button label. */
  labelKey: string;
  accepts: "polygon" | "line";
  /** It has a use for a polygon's holes too. */
  holes?: boolean;
  use: (points: LatLon[], holes?: LatLon[][]) => void;
}

export const useImportTargets = create<{ targets: ImportTarget[] }>(() => ({ targets: [] }));

/** Offer a destination for imported shapes. Returns an unregister function. */
export function registerImportTarget(t: ImportTarget): () => void {
  useImportTargets.setState((s) => ({ targets: [...s.targets.filter((x) => x.id !== t.id), t] }));
  return () => useImportTargets.setState((s) => ({ targets: s.targets.filter((x) => x !== t) }));
}

/** Where a .plan's fence and rally points go, and come from when saving. Set by the fence feature. */
export const planSinks: {
  fence?: { load: (f: PlanFence) => void; save: () => PlanFence };
  rally?: { load: (pts: RallyPoint[]) => void; save: () => RallyPoint[] };
} = {};

// ------------------------------------------------------------ geometry

/** Metres east/north of `o`, good enough over a mission's extent. */
function local(o: LatLon) {
  const ky = 111_320;
  const kx = 111_320 * Math.cos((o.lat * Math.PI) / 180);
  return (p: LatLon) => [(p.lon - o.lon) * kx, (p.lat - o.lat) * ky] as const;
}

/**
 * Drop points closer than `tol` metres to the line through their neighbours
 * (Douglas-Peucker), so a traced line doesn't become hundreds of waypoints.
 * Iterative, so long tracks can't overflow the stack.
 */
export function simplify<T extends LatLon>(pts: T[], tol: number): T[] {
  if (pts.length < 3 || tol <= 0) return pts.slice();
  const xy = pts.map(local(pts[0]));
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = xy[a];
    const [bx, by] = xy[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = xy[i];
      let d: number;
      if (len2 === 0) d = Math.hypot(px - ax, py - ay);
      else {
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
        d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      }
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > tol) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

export interface WaypointOptions {
  alt: number;
  frame: number;
  /** Simplify lines and polygons to this many metres; 0 keeps every vertex. */
  tolerance: number;
  /** Use the file's altitudes where it has them (with `frame`). */
  fileAlt: boolean;
}

/** The points a set of features turns into, in order: a polygon walks its ring and closes back on its first point. */
export function waypointPoints(features: GeoFeature[], tolerance: number): GeoFeature["points"] {
  const out: GeoFeature["points"] = [];
  for (const f of features) {
    let pts = f.shape === "polygon" ? [...f.points, f.points[0]] : f.points;
    if (f.shape !== "point") pts = simplify(pts, tolerance);
    for (const p of pts) {
      const last = out[out.length - 1];
      if (last && distanceM(last.lat, last.lon, p.lat, p.lon) < 0.05) continue;
      out.push(p);
    }
  }
  return out;
}

/** Waypoints from features, with the planner defaults (spline, hold, radius). */
export function featuresToWaypoints(features: GeoFeature[], o: WaypointOptions): MissionItem[] {
  return waypointPoints(features, o.tolerance).map((p, i) =>
    withPlannerDefaults(newWaypoint(i + 1, p.lat, p.lon, o.fileAlt && p.alt !== null ? p.alt : o.alt, o.frame)),
  );
}

/**
 * Append `wps` to a mission, or start one with a home row: `home` when given
 * (e.g. the row being replaced), else the vehicle's home with its height.
 */
export function appendWaypoints(mission: MissionItem[], wps: MissionItem[], home?: MissionItem | null): MissionItem[] {
  const base = mission.length ? mission : [home ? { ...home } : homeItem()];
  return renumber([...base, ...wps]);
}

export function summarize(features: GeoFeature[]) {
  const n = { point: 0, line: 0, polygon: 0, vertices: 0 };
  for (const f of features) {
    n[f.shape]++;
    n.vertices += f.points.length + (f.holes ?? []).reduce((a, h) => a + h.length, 0);
  }
  return n;
}

// ------------------------------------------------------------ overlays

export interface Overlay {
  id: number;
  name: string;
  visible: boolean;
  features: GeoFeature[];
}

const OVERLAY_KEY = "mavcraft.overlays";
/** Room for the overlays kept for next time, in characters (localStorage is small). */
const PERSIST_MAX = 1_000_000;

function loadOverlays(): Overlay[] {
  try {
    const raw = globalThis.localStorage?.getItem(OVERLAY_KEY);
    const v = raw ? (JSON.parse(raw) as Overlay[]) : [];
    return Array.isArray(v) ? v.filter((o) => o && Array.isArray(o.features)) : [];
  } catch {
    return [];
  }
}

/** The overlays that fit in `room`, in order. One too big stays for the session only, without taking the others with it. */
export function overlaysThatFit(list: Overlay[], room = PERSIST_MAX): Overlay[] {
  // Two brackets, and a comma between each.
  let left = room - 1;
  return list.filter((o) => {
    const size = JSON.stringify(o).length + 1;
    if (size > left) return false;
    left -= size;
    return true;
  });
}

/** Keep the overlays for next time; returns the ones that are. */
function saveOverlays(list: Overlay[]): Overlay[] {
  try {
    const kept = overlaysThatFit(list);
    globalThis.localStorage?.setItem(OVERLAY_KEY, JSON.stringify(kept));
    return kept;
  } catch {
    return []; // storage unavailable or full
  }
}

interface OverlayStore {
  overlays: Overlay[];
  /** False: too big to be there after a restart. */
  add: (name: string, features: GeoFeature[]) => boolean;
  toggle: (id: number) => void;
  remove: (id: number) => void;
}

export const useOverlays = create<OverlayStore>((set, get) => {
  const commit = (overlays: Overlay[]) => {
    set({ overlays });
    return saveOverlays(overlays);
  };
  return {
    overlays: loadOverlays(),
    add: (name, features) => {
      const id = Math.max(0, ...get().overlays.map((o) => o.id)) + 1;
      return commit([...get().overlays, { id, name, visible: true, features }]).some((o) => o.id === id);
    },
    toggle: (id) => void commit(get().overlays.map((o) => (o.id === id ? { ...o, visible: !o.visible } : o))),
    remove: (id) => void commit(get().overlays.filter((o) => o.id !== id)),
  };
});

// ------------------------------------------------------------ the open dialog

/** Shapes waiting for the user to say what they are for. */
export const usePendingImport = create<{ pending: { name: string; features: GeoFeature[] } | null }>(() => ({ pending: null }));
