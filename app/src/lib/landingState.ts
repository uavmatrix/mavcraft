// The landing pattern being edited in the Plan view, and putting it into the
// mission. Like a survey it stays editable after it is inserted: while its
// rows are untouched, "Update" replaces them. Opening the tool on a mission
// that already ends in a landing pattern (downloaded or opened from a file)
// picks that one up for editing.
import { create } from "zustand";
import type { MissionItem } from "./core";
import { bearingDeg, distanceM } from "./geo";
import { CMD, isNavWithPosition, renumber } from "./mission";
import { definePrefs } from "./prefs";
import { live, useApp } from "./store";
import { useGeo } from "./geofence";
import { useSurvey } from "./surveyState";
import { currentVehicle } from "./surveyState";
import { LANDING_SETTINGS, defaultPattern, findLanding, landingItems, landingKindsFor, type LandingKind, type LandingPattern, type LandingSettings } from "./landing";
import type { LatLon, SurveyVehicle } from "./survey";

export const useLandingPrefs = definePrefs<LandingSettings>("landing", LANDING_SETTINGS);

interface Block {
  start: number;
  rows: string;
}

interface LandingState {
  pattern: LandingPattern | null;
  block: Block | null;
  set: (p: Partial<Omit<LandingState, "set">>) => void;
}

export const useLanding = create<LandingState>()((set) => ({
  pattern: null,
  block: null,
  set: (p) => set(p),
}));

/** Compare rows by what the vehicle gets, not by sequence numbers. */
function strip(it: MissionItem) {
  return [it.command, it.frame, it.param1, it.param2, it.param3, it.param4, it.x, it.y, it.z];
}

const rowsOf = (items: MissionItem[]) => JSON.stringify(items.map(strip));

/**
 * Open the landing tool: the mission's own landing pattern if it has one,
 * else a new one at home (or `fallback`), lined up with the last leg.
 */
export function startLanding(v: SurveyVehicle | null, fallback: LatLon) {
  const kinds = landingKindsFor(v);
  if (!kinds.length) return;
  // One tool on the map at a time.
  useSurvey.getState().set({ shape: null, block: null });
  const mission = useApp.getState().mission;
  const found = findLanding(mission);
  if (found) {
    useLandingPrefs.getState().set({ frame: found.frame, stopCamera: found.stopCamera || useLandingPrefs.getState().stopCamera });
    const p = kinds.includes(found.pattern.kind) ? found.pattern : { ...found.pattern, kind: kinds[0] };
    useLanding.getState().set({ pattern: p, block: { start: found.start, rows: rowsOf(mission.slice(found.start, found.start + found.count)) } });
    return;
  }
  const t = live.t;
  const home = t?.has_home ? { lat: t.home_lat, lon: t.home_lon } : mission[0] && mission[0].x !== 0 ? { lat: mission[0].x, lon: mission[0].y } : null;
  const land = home ?? fallback;
  // Fly the final from where the mission was: the last positioned row, if it isn't on top of the runway.
  let heading = 0;
  for (let i = mission.length - 1; i >= 1; i--) {
    const it = mission[i];
    if (isNavWithPosition(it) && distanceM(it.x, it.y, land.lat, land.lon) > 50) {
      heading = Math.round(bearingDeg(it.x, it.y, land.lat, land.lon));
      break;
    }
  }
  useLanding.getState().set({ pattern: defaultPattern(kinds[0], land, heading), block: null });
}

export function cancelLanding() {
  useLanding.getState().set({ pattern: null, block: null });
}

/** Switch between a fixed-wing and a VTOL landing, keeping the place and course. */
export function changeLandingKind(kind: LandingKind) {
  const st = useLanding.getState();
  if (!st.pattern || st.pattern.kind === kind) return;
  const d = defaultPattern(kind, st.pattern.land, st.pattern.heading);
  st.set({ pattern: { ...st.pattern, kind, final: d.final } });
}

// Fence/rally editing and surveys take over the map: put the landing away.
useGeo.subscribe((g, prev) => {
  if (g.layer !== prev.layer && g.layer !== "mission") cancelLanding();
});
useSurvey.subscribe((s, prev) => {
  if (s.shape && !prev.shape) cancelLanding();
});

const ENDS = new Set<number>([CMD.NAV_RETURN_TO_LAUNCH]);

/** Where the landing's rows go: in place of its own untouched rows, else at the end (in place of a closing Return). */
export function landingInsertion(mission: MissionItem[], block: Block | null): { at: number; remove: number; replacesReturn: boolean } {
  if (block) {
    const n = (JSON.parse(block.rows) as unknown[]).length;
    const now = mission.slice(block.start, block.start + n);
    if (now.length === n && rowsOf(now) === block.rows) return { at: block.start, remove: n, replacesReturn: false };
  }
  // The landing ends the mission: a Return after it would never run.
  const last = mission[mission.length - 1];
  if (mission.length > 1 && last && ENDS.has(last.command)) return { at: mission.length - 1, remove: 1, replacesReturn: true };
  return { at: Math.max(1, mission.length), remove: 0, replacesReturn: false };
}

/** The landing placed in the mission. */
export function placeLanding(
  mission: MissionItem[],
  p: LandingPattern,
  s: LandingSettings,
  v: SurveyVehicle,
  block: Block | null,
): { mission: MissionItem[]; block: Block; replacesReturn: boolean } {
  const base = mission.length ? mission : [homeItem()];
  const { at, remove, replacesReturn } = landingInsertion(base, block);
  const before = base.slice(0, at);
  const after = base.slice(at + remove);
  const items = landingItems(p, s, v, before);
  const next = renumber([...before, ...items, ...after]);
  return { mission: next, block: { start: at, rows: rowsOf(next.slice(at, at + items.length)) }, replacesReturn };
}

/** Insert (or update) the landing in the store's mission. */
export function commitLanding(): { ok: boolean; count: number; replacesReturn: boolean } {
  const st = useLanding.getState();
  const { v } = currentVehicle();
  if (!st.pattern || !v || !landingKindsFor(v).includes(st.pattern.kind)) return { ok: false, count: 0, replacesReturn: false };
  const app = useApp.getState();
  const r = placeLanding(app.mission, st.pattern, useLandingPrefs.getState(), v, st.block);
  app.set({ mission: r.mission, missionDirty: true, selectedWp: null });
  st.set({ block: r.block });
  return { ok: true, count: (JSON.parse(r.block.rows) as unknown[]).length, replacesReturn: r.replacesReturn };
}

function homeItem(): MissionItem {
  const t = live.t;
  return {
    seq: 0,
    frame: 0,
    command: CMD.NAV_WAYPOINT,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    x: t?.has_home ? t.home_lat : (t?.lat ?? 0),
    y: t?.has_home ? t.home_lon : (t?.lon ?? 0),
    z: 0,
  };
}
