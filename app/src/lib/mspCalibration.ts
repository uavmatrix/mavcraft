// INAV and Betaflight calibration helpers (Setup › Accelerometer, Compass).
import type { AccelPose } from "./calibration";

/** INAV's six positions by the index the board gives them
 *  (sensors/acceleration.c getPrimaryAxisIndex): top up, top down, nose up,
 *  nose down, right side down, left side down. */
export const INAV_POSES: AccelPose[] = ["level", "back", "noseUp", "noseDown", "right", "left"];

/** The order the page asks for them: level first (a reading top up starts
 *  the set again), then the sides, the nose, the back. */
const ASK_ORDER: AccelPose[] = ["level", "left", "right", "noseDown", "noseUp", "back"];

/** The position to ask for next, from the board's done flags (by index). */
export function nextPose(done: boolean[]): AccelPose {
  if (!done[0] || done.every(Boolean)) return "level";
  return ASK_ORDER.find((p) => !done[INAV_POSES.indexOf(p)]) ?? "level";
}

/** Whether two x, y, z readings are the same (both missing counts as same). */
export function sameTriplet(a: number[] | null, b: number[] | null): boolean {
  if (!a || !b) return a === b;
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
