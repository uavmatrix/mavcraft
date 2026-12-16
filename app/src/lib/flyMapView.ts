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
}
