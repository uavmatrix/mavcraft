// The planned mission as plugins with `plan.check` see it: the rows, and the
// flight as a timeline (seconds from the start, position, height above sea
// level and above the ground where known), from the same walk as the Plan
// view's mission stats. Plugins answer with findings for the Plan airspace
// check (lib/pluginLive.ts), tied to the plan they were sent by its key.
import type { MissionItem } from "./core";
import { useApp } from "./store";
import { isNavWithPosition } from "./mission";
import { missionStats, newTrack, vehicleSpeeds } from "./missionStats";
import { withVehicleHome } from "./homeItem";
import { homeAmsl } from "./airspaceCheck";
import { groundElevation } from "./offline";
import { ignoresAltitude } from "./mission";
import { findingsFor, usePluginLive } from "./pluginLive";

/** Most points of the timeline sent (the walk's corners, thinned evenly). */
export const MAX_PATH = 400;

export interface PlanPoint {
  /** Seconds after the mission starts. */
  t: number;
  lat: number;
  lon: number;
  /** Metres above sea level, null when home's height is unknown. */
  amsl: number | null;
  /** Metres above the ground under it, null when no elevation is known there. */
  agl: number | null;
}

export interface PlanEvent {
  /** Changes with every edit; findings name the plan they are for. */
  key: string;
  /** Rows with a position (home first): mission row number, command, place and height as planned. */
  items: { seq: number; command: number; frame: number; lat: number; lon: number; alt: number }[];
  path: PlanPoint[];
  /** Seconds from start to end, null when the walk can't time it. */
  duration: number | null;
  /** When the plan would start if flown now (ms since 1970); plugins compare active times with it. */
  start: number;
}

/** A short stable key for a plan: rows only (what the vehicle would fly). */
export function planKey(items: MissionItem[]): string {
  let h = 2166136261;
  const s = JSON.stringify(items.map((i) => [i.command, i.frame, i.x, i.y, i.z, i.param1, i.param2, i.param3, i.param4]));
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return `${items.length}-${(h >>> 0).toString(36)}`;
}

/** Evenly thinned to at most `max`, first and last kept. */
export function thin<T>(a: T[], max = MAX_PATH): T[] {
  if (a.length <= max) return a;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(a[Math.round((i * (a.length - 1)) / (max - 1))]);
  return out;
}

/** The plan in the store as plugins get it; null when it has fewer than two rows or no home. */
export async function planEvent(items = useApp.getState().mission, now = Date.now(), ground: (lat: number, lon: number) => Promise<number | null> = groundElevation): Promise<PlanEvent | null> {
  const plan = withVehicleHome(items);
  const home = plan[0];
  if (plan.length < 2 || !home || (home.x === 0 && home.y === 0)) return null;
  const s = useApp.getState();
  const fw = s.t?.firmware ?? null;
  const cls = s.t?.class ?? null;
  const surface = ignoresAltitude(fw, cls);
  const model = { ...(s.vehicleSeen ? vehicleSpeeds(s.params, fw, cls, s.profile?.kind.vtol === "yes") : vehicleSpeeds({}, "ardupilot", "copter")).model, cruise: s.settings.planSpeed };
  const track = newTrack();
  const stats = missionStats(plan, model, { track, surface });
  const h0 = homeAmsl(plan);
  const pts = thin<{ t: number; lat: number; lon: number; alt: number }>(track.points.length ? track.points : [{ t: 0, lat: home.x, lon: home.y, alt: 0 }]);
  const path: PlanPoint[] = await Promise.all(
    pts.map(async (p) => {
      const amsl = h0 !== null ? h0 + p.alt : null;
      const g = await ground(p.lat, p.lon).catch(() => null);
      return { t: Math.round(p.t), lat: p.lat, lon: p.lon, amsl, agl: amsl !== null && g !== null ? Math.max(0, amsl - g) : null };
    }),
  );
  return {
    key: planKey(plan),
    items: plan
      .map((it, i) => ({ it, i }))
      .filter(({ it, i }) => i === 0 || (isNavWithPosition(it) && (it.x !== 0 || it.y !== 0)))
      .map(({ it, i }) => ({ seq: i, command: it.command, frame: it.frame, lat: it.x, lon: it.y, alt: it.z })),
    path,
    duration: stats && !stats.open && !stats.endless ? Math.round(stats.time.total) : null,
    start: now,
  };
}

/** Plugins' findings for this plan, worst first; none while they still check an older one. */
export function currentFindings(items: MissionItem[], st = usePluginLive.getState()) {
  if (!st.planKey || st.planKey !== planKey(withVehicleHome(items))) return [];
  return findingsFor(st.planKey, st);
}
