// The Fly map's view, kept while the user is on another page (Plan, Setup,
// Params, Tools), so coming back shows the map exactly as it was left: same
// centre, zoom and follow state in 2D, same camera in 3D, with no animation
// and no "centre on the vehicle" jump. The main window's view lives in memory
// only: a restart starts the usual way, on the vehicle. The map window's is
// also kept in local storage, so closing and opening that window again (it is
// a new page each time) finds it where it was.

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
  !!v && Array.isArray(v.position) && v.position.length === 3 && v.position.every(num) && [v.heading, v.pitch, v.roll].every(num) && validFollow(v.follow);

export const saved2d = (key: string): View2D | null => {
  const v = views2d.get(key) ?? load<View2D>("2d", key);
  return valid2d(v) ? v : null;
};
export const save2d = (key: string, v: View2D) => {
  views2d.set(key, v);
  store("2d", key, v);
};
export const saved3d = (key: string): View3D | null => {
  const v = views3d.get(key) ?? load<View3D>("3d", key);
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
}
