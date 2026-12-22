// The Plan tools that are drawn on the map, and what each drawing becomes.
import { distanceM } from "./geo";
import { useGeo, type FenceZone } from "./geofence";
import { startDraw } from "./mapDraw";
import type { LatLon, SurveyKind } from "./survey";
import { addRing, cancelSurvey, startSurvey } from "./surveyState";
import { cancelLanding } from "./landingState";
import { cancelDelivery } from "./deliveryState";

export const DRAW_COLOR = { area: "#f97316", keepOut: "#ef4444", keepIn: "#22c55e", place: "#22d3ee" } as const;

const SHAPE = { grid: "area", corridor: "line", structure: "circle" } as const;

/** The mission's own list, with nothing else being edited on the map. */
function clearMap() {
  if (useGeo.getState().layer !== "mission") useGeo.getState().set({ layer: "mission", sel: null });
  cancelSurvey();
  cancelLanding();
  cancelDelivery();
}

/** Draw a new survey: its area, the corridor's line, or the structure from its middle to its edge. */
export function drawSurvey(kind: SurveyKind) {
  clearMap();
  startDraw({ tool: kind, shape: SHAPE[kind], color: DRAW_COLOR.area, done: (pts) => startSurvey(kind, pts) });
}

/** Draw one more area, or a no-fly zone, of the survey being edited. */
export function drawRing(hole: boolean) {
  startDraw({ tool: hole ? "noFly" : "moreArea", shape: "area", color: hole ? DRAW_COLOR.keepOut : DRAW_COLOR.area, done: (pts) => addRing(hole, pts) });
}

/** Click one place for the landing or the delivery. */
export function drawPlace(tool: "landing" | "delivery", done: (at: LatLon) => void) {
  clearMap();
  startDraw({ tool, shape: "spot", color: DRAW_COLOR.place, done: ([at]) => done(at) });
}

/** Draw a fence zone. */
export function drawZone(kind: FenceZone["kind"], inclusion: boolean) {
  startDraw({
    tool: `${inclusion ? "keepIn" : "keepOut"}${kind === "circle" ? "Circle" : "Area"}`,
    shape: kind === "circle" ? "circle" : "area",
    color: inclusion ? DRAW_COLOR.keepIn : DRAW_COLOR.keepOut,
    done: (pts) => {
      const g = useGeo.getState();
      const [c, e] = pts;
      const zone: FenceZone = kind === "circle" ? { kind, inclusion, points: [c], radius: Math.max(1, Math.round(distanceM(c.lat, c.lon, e.lat, e.lon))) } : { kind, inclusion, points: pts, radius: 0 };
      g.set({ zones: [...g.zones, zone], fenceDirty: true, sel: { kind: "zone", i: g.zones.length } });
    },
  });
}
