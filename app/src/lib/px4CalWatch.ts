// Watches a running PX4 calibration through the vehicle's HEARTBEAT, so the
// Setup pages never stay busy for a calibration that isn't running any more.
// (A calibration the vehicle never starts is `watchPx4CalStart`'s, in px4.ts.)
//
// PX4 reports MAV_STATE_CALIBRATING in its HEARTBEAT for as long as any
// calibration runs, and goes back to standby about 2 s after "[cal]
// calibration done". The [cal] texts can be lost, and the vehicle can restart
// mid-calibration (power cycle, crash); then nothing ever says it ended. Some
// PX4 calibrations also hang inside the vehicle (baro on SIH loops forever and
// refuses Cancel and reboot): only a power cycle ends those.
import i18n from "../i18n";
import { px4CalBusy, usePx4Cal, type Px4CalState } from "./px4";
import { useApp } from "./store";

/** MAV_STATE_CALIBRATING. */
export const MAV_STATE_CALIBRATING = 2;
/** Out of the calibrating state this long, with no result: it ended without telling us. */
export const ENDED_MS = 4000;

export interface Px4CalWatch {
  /** The vehicle said it was calibrating at least once during this calibration. */
  sawCal: boolean;
  /** When the vehicle left the calibrating state, while we still show it running. */
  offSince: number | null;
}

export const WATCH_IDLE: Px4CalWatch = { sawCal: false, offSince: null };

/** The calibration ended without a result (restart, lost text). */
export type Px4CalVerdict = "ended" | null;

/** One step of the watch. `sysStatus` is the vehicle's HEARTBEAT system_status
 *  (undefined: no telemetry). Pure. */
export function px4CalWatchStep(cal: Px4CalState, w: Px4CalWatch, sysStatus: number | undefined, now: number): { w: Px4CalWatch; verdict: Px4CalVerdict } {
  if (!px4CalBusy(cal)) return { w: WATCH_IDLE, verdict: null };
  const watch = w;
  if (sysStatus === undefined) return { w: watch, verdict: null };
  if (sysStatus === MAV_STATE_CALIBRATING) return { w: { ...watch, sawCal: true, offSince: null }, verdict: null };
  // "running" means the start text came: that's evidence enough, even if no
  // heartbeat sample caught the calibrating state (a short calibration, a lost heartbeat).
  if (!watch.sawCal && cal.status !== "running") return { w: watch, verdict: null };
  const offSince = watch.offSince ?? now;
  return { w: { ...watch, offSince }, verdict: now - offSince >= ENDED_MS ? "ended" : null };
}

let timer: ReturnType<typeof setInterval> | null = null;
let watch: Px4CalWatch = WATCH_IDLE;

/** Check the running PX4 calibration once a second. Safe to call more than once. */
export function startPx4CalWatch() {
  if (timer) return;
  // A calibration that ended resets the watch at once, so a retry before the
  // next tick never inherits the last attempt's timers.
  usePx4Cal.subscribe((s) => {
    if (!px4CalBusy(s.cal)) watch = WATCH_IDLE;
  });
  timer = setInterval(() => {
    const st = usePx4Cal.getState();
    const app = useApp.getState();
    const sys = app.t?.firmware === "px4" ? app.t.system_status : undefined;
    const r = px4CalWatchStep(st.cal, watch, sys, Date.now());
    watch = r.w;
    if (r.verdict === "ended") {
      st.set({ ...st.cal, status: "failed", current: null, holdStill: false, note: i18n.t("setup.px4.cal.ended") });
    }
  }, 1000);
}
