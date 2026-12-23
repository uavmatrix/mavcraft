// Drawing on the Plan map: a tool is picked, then the place is clicked, corner
// by corner. Both maps feed it their clicks (components/drawLayer.ts and
// map3d/plan3d.ts), the bar on the map says what the next click does
// (components/plan/MapHint.tsx), and what the drawing becomes is up to the tool
// that asked for it (lib/planDraw.ts).
import { create } from "zustand";
import { distanceM } from "./geo";
import type { LatLon } from "./survey";
import { useGeo } from "./geofence";

/** area: corners, closed. line: points, open. circle: its middle, then its edge. spot: one place. */
export type DrawShape = "area" | "line" | "circle" | "spot";
export type DrawTool = "grid" | "corridor" | "structure" | "landing" | "delivery" | "moreArea" | "noFly" | "keepInArea" | "keepInCircle" | "keepOutArea" | "keepOutCircle";

export interface DrawJob {
  tool: DrawTool;
  shape: DrawShape;
  color: string;
  /** Called once with the finished drawing. */
  done: (pts: LatLon[]) => void;
}

interface DrawState {
  job: DrawJob | null;
  pts: LatLon[];
  /** Where the mouse is on the map, for the line that follows it. */
  cursor: LatLon | null;
}

export const useDraw = create<DrawState>()(() => ({ job: null, pts: [], cursor: null }));

/** How close to a drawn point a click counts as on it, screen px. */
export const DRAW_SNAP = 14;

const FEWEST: Record<DrawShape, number> = { area: 3, line: 2, circle: 2, spot: 1 };

export const drawing = () => useDraw.getState().job !== null;
export const startDraw = (job: DrawJob) => useDraw.setState({ job, pts: [], cursor: null });
export const cancelDraw = () => drawing() && useDraw.setState({ job: null, pts: [], cursor: null });
export const canFinish = (d: DrawState) => !!d.job && d.pts.length >= FEWEST[d.job.shape];

export function finishDraw() {
  const d = useDraw.getState();
  if (!canFinish(d)) return;
  const { job, pts } = d;
  // Put away first: the tool may start something that looks at what is being drawn.
  cancelDraw();
  job!.done(pts);
}

/**
 * A click on either map while something is drawn. `on` says whether the click is
 * on top of a point: on an area's first corner, or again on the last point (a
 * double-click), it finishes the drawing. True when the click was used.
 */
export function drawClick(p: LatLon, on: (q: LatLon) => boolean): boolean {
  const d = useDraw.getState();
  if (!d.job) return false;
  const last = d.pts[d.pts.length - 1];
  const { shape } = d.job;
  if (last && on(last)) {
    finishDraw();
    return true;
  }
  // With two corners there is no area to finish, and a second corner on top of the first makes none.
  if (shape === "area" && d.pts.length >= 2 && on(d.pts[0])) {
    finishDraw();
    return true;
  }
  useDraw.setState({ pts: [...d.pts, p] });
  if (shape === "spot" || (shape === "circle" && d.pts.length === 1)) finishDraw();
  return true;
}

export const drawHover = (p: LatLon | null) => drawing() && useDraw.setState({ cursor: p });

/** Take the last point away; with none left, put the tool away. */
export function undoDraw() {
  const d = useDraw.getState();
  if (d.pts.length) useDraw.setState({ pts: d.pts.slice(0, -1) });
  else cancelDraw();
}

/** What the maps draw: the points so far with the mouse as the next one, and a circle's radius. */
export function drawPreview(d: DrawState): { line: LatLon[]; closed: boolean; circle: { c: LatLon; r: number } | null } {
  const pts = d.cursor ? [...d.pts, d.cursor] : d.pts;
  if (d.job?.shape === "circle") {
    const [c, e] = pts;
    return { line: [], closed: false, circle: d.pts.length && c && e ? { c, r: distanceM(c.lat, c.lon, e.lat, e.lon) } : null };
  }
  if (!d.job || d.job.shape === "spot" || !d.pts.length) return { line: [], closed: false, circle: null };
  return { line: pts, closed: d.job.shape === "area" && pts.length > 2, circle: null };
}

// Another list (fence, rally) or back to the mission: what was being drawn belongs to the one left.
useGeo.subscribe((g, prev) => {
  if (g.layer !== prev.layer) cancelDraw();
});
