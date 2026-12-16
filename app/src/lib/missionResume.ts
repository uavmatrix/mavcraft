// Resume mission: remembers, per vehicle, the mission item it was flying to
// when it left the mission (an RTL, a mode change, a landing, a battery swap),
// so the Fly view can offer to continue there in the air, or rebuild the
// mission from the last waypoint reached once it is back on the ground. The
// core does the rebuild and upload (Gcs::mission_resume); this file only
// tracks where the mission stopped and picks what to offer.
import type { MissionItem, Telemetry } from "./core";
import { isNavWithPosition } from "./mission";
import { definePrefs } from "./prefs";

const NAV_TAKEOFF = 22;
const NAV_VTOL_TAKEOFF = 84;
const NAV_RETURN_TO_LAUNCH = 20;
const NAV_LAND = 21;
const NAV_VTOL_LAND = 85;

/** What the app remembers about one vehicle's mission. */
export interface ResumeRecord {
  /** The item it was last seen flying to in the mission mode (UI numbering, home = 0). */
  wp: number;
  /** In the mission mode, armed, right now. */
  active: boolean;
  /** Where the mission stopped, or null while it runs or after the offer was used or dismissed. */
  stoppedAt: number | null;
  /** The mode it left the mission for ("" when it disarmed in the mission mode). */
  stoppedBy: string;
  /** The rebuilt mission is on the vehicle: it resumes at this item (new numbering). */
  readyAt: number | null;
  /**
   * Fingerprint of the mission on the vehicle when it stopped (the core's
   * `mission_resume::fingerprint`), or of the rebuilt one once it is ready.
   * An offer is only kept, and a rebuild only runs, while the vehicle still
   * has that mission: not after a new plan, a second rebuild, or on another
   * vehicle that uses the same system id.
   */
  fp: string | null;
  /** Wall-clock time of the last change, ms. */
  at: number;
  /**
   * The vehicle said it flew the whole mission (MISSION_CURRENT state
   * complete): nothing is left to continue or rebuild, whatever mode it
   * leaves for afterwards (an RTL pressed while it hovers at the last waypoint).
   */
  done?: boolean;
}

export const EMPTY: ResumeRecord = { wp: 0, active: false, stoppedAt: null, stoppedBy: "", readyAt: null, fp: null, at: 0 };

/** An offer older than this is forgotten (a mission from yesterday is no use). */
export const MAX_AGE_MS = 12 * 3600_000;

export const useResume = definePrefs<{ records: Record<string, ResumeRecord> }>("missionResume", { records: {} });

/**
 * Forget what the app remembers for these system ids: a vehicle that just
 * started (a new simulator) has flown no mission yet, whatever an earlier
 * vehicle on the same id did.
 */
export function forgetResume(sysids: number[]) {
  const store = useResume.getState();
  const records = { ...store.records };
  let changed = false;
  for (const id of sysids) {
    if (records[String(id)]) {
      delete records[String(id)];
      changed = true;
    }
  }
  if (changed) store.set({ records });
}

type Tel = Pick<Telemetry, "armed" | "mode" | "wp_current"> & Partial<Pick<Telemetry, "mission_state" | "nav_command">>;

/** MISSION_CURRENT.mission_state: every item of the mission was flown. */
const MISSION_COMPLETE = 5;

/**
 * One telemetry step. `missionMode` is the vehicle's mission mode from the
 * core's commands (AUTO, Mission...), null when it has none. Returns `rec`
 * itself when nothing changed, so callers save only real changes.
 */
export function track(rec: ResumeRecord, t: Tel, missionMode: string | null, now: number): ResumeRecord {
  if (!missionMode) return rec;
  // A record from long ago (the app was closed mid-mission) starts afresh.
  if (rec !== EMPTY && now - rec.at > MAX_AGE_MS) rec = EMPTY;
  const inMission = t.armed && t.mode === missionMode;
  if (inMission) {
    // A rebuilt mission armed in the mission mode still needs its start
    // (ArduCopter waits on the ground for MISSION_START): it stays ready
    // until it is past the takeoff.
    if (rec.readyAt !== null && t.wp_current <= 1) return rec;
    if (t.wp_current > 0 && (t.wp_current !== rec.wp || !rec.active || rec.stoppedAt !== null || rec.readyAt !== null)) {
      return { wp: t.wp_current, active: true, stoppedAt: null, stoppedBy: "", readyAt: null, fp: null, at: now, done: t.mission_state === MISSION_COMPLETE };
    }
    if (t.mission_state === MISSION_COMPLETE && rec.active && !rec.done) return { ...rec, done: true, at: now };
    return rec;
  }
  // Its own Return item ends the mission too: ArduPlane switches to RTL mode for it.
  const complete = t.mission_state === MISSION_COMPLETE || t.nav_command === NAV_RETURN_TO_LAUNCH;
  if (rec.active) {
    // Left the mission: by a mode change, or disarmed in the mission mode (landed at its end, or a crash).
    return { ...rec, active: false, stoppedAt: rec.wp, stoppedBy: t.mode === missionMode ? "" : t.mode, fp: null, at: now, done: rec.done || complete };
  }
  // HEARTBEAT and MISSION_CURRENT come apart: "complete" can arrive just after the mode change.
  // (Or the mission's Return item: MISSION_CURRENT moves on to it just after the HEARTBEAT says RTL.)
  if (complete && rec.stoppedAt !== null && rec.readyAt === null && !rec.done && (t.mission_state === MISSION_COMPLETE || t.wp_current > rec.stoppedAt)) return { ...rec, done: true, at: now };
  return rec;
}

/** The record to show: none when it is too old. */
export function current(rec: ResumeRecord | undefined, now: number): ResumeRecord | null {
  if (!rec || now - rec.at > MAX_AGE_MS) return null;
  return rec;
}

function isTakeoff(c: number) {
  return c === NAV_TAKEOFF || c === NAV_VTOL_TAKEOFF;
}

/** A navigation item with a position: a place the vehicle flies to (MAV_CMD 16-95, like the core). Not an ROI or a home setting. */
export function isWaypoint(it: MissionItem) {
  return it.command >= 16 && it.command <= 95 && isNavWithPosition(it);
}

/** Waypoints still to fly from `cur` on (landing and return items don't count). */
export function remaining(items: MissionItem[], cur: number): number {
  return items.slice(Math.max(cur, 1)).filter((it) => isWaypoint(it) && !isTakeoff(it.command) && it.command !== NAV_LAND && it.command !== NAV_VTOL_LAND).length;
}

/** The mission was flown to its end (or only its landing was left). */
export function finished(items: MissionItem[], stoppedAt: number): boolean {
  return items.length < 2 || remaining(items, stoppedAt) === 0;
}

/** Positioned waypoints after the takeoff, the items one can resume at. */
export function resumable(items: MissionItem[]): number[] {
  const takeoff = items.findIndex((it) => isTakeoff(it.command));
  const out: number[] = [];
  items.forEach((it, i) => {
    if (i > Math.max(takeoff, 0) && isWaypoint(it) && !isTakeoff(it.command) && it.command !== NAV_RETURN_TO_LAUNCH) out.push(i);
  });
  // Resuming at the first waypoint after the takeoff skips nothing: not offered.
  return out.slice(1);
}

/**
 * The item to offer by default: the last waypoint reached before the one it
 * was flying to, so a leg cut short (a survey line) is flown again whole.
 * Mirrors `mission_resume::default_from` in the core.
 */
export function defaultFrom(items: MissionItem[], stoppedAt: number): number | null {
  const ok = resumable(items);
  // Stopped on the way to the first waypoint (or before): nothing flown to skip.
  if (ok.length === 0 || stoppedAt <= ok[0]) return stoppedAt === ok[0] ? ok[0] : null;
  const before = ok.filter((i) => i < stoppedAt);
  return before[before.length - 1];
}

/** Waypoints the rebuilt mission leaves out when it resumes at `from`. */
export function skippedBefore(items: MissionItem[], from: number): number {
  return items.slice(1, from).filter((it) => isWaypoint(it) && !isTakeoff(it.command)).length;
}

/** Step `from` to the previous or next item one can resume at. */
export function stepFrom(items: MissionItem[], from: number, dir: -1 | 1): number {
  const ok = resumable(items);
  const i = ok.indexOf(from);
  if (i < 0) return ok[0] ?? from;
  return ok[Math.min(ok.length - 1, Math.max(0, i + dir))];
}
