// Which parameters differ from the firmware's defaults because of the user, and
// which because of a calibration, the sensors or something else. What was
// changed from here comes from the core (gcs/param_edits.rs), per drone.
import { locale } from "./locale";
import { fromSensors, sameValue } from "./paramFile";
import type { ParamEdit } from "./core";
import type { Doc } from "./paramDocs";

export type ChangeKind = "byYou" | "sensors" | "other";

/** In the order they are listed. */
export const CHANGE_KINDS: ChangeKind[] = ["byYou", "sensors", "other"];

/**
 * Whether the vehicle holds this value. Whole numbers (bitmasks, ids) match
 * exactly, or as the f32 ArduPilot sends them in; others within f32 rounding.
 */
export const holds = (value: number, want: number) =>
  Number.isInteger(value) && Number.isInteger(want) ? value === want || value === Math.fround(want) : sameValue(value, want);

/** Whether writing this value would change nothing: the vehicle has it, or the 32-bit number nearest to it. */
export const alreadyHas = (value: number, want: number) => value === want || value === Math.fround(want);

/**
 * Who changed this parameter, or null when nobody did. `written`: it changed
 * since connecting, which stands in for a default the vehicle doesn't report.
 */
export function changeKind(
  p: { name: string; value: number },
  about: { def?: number; written?: boolean; edit?: ParamEdit; doc?: Doc },
): ChangeKind | null {
  const { def, written, edit, doc } = about;
  // Another value now: something else changed it since.
  const ours = edit && holds(p.value, edit.value);
  if (ours && !edit.calibration) return "byYou";
  if (def === undefined ? !written && !ours : holds(p.value, def)) return null;
  return ours || fromSensors(p.name, doc) ? "sensors" : "other";
}

/** When it was changed: "23 Dec, 21:04", with the year when it isn't this one. */
export function changedWhen(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const year = d.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric";
  return d.toLocaleString(locale(), { day: "numeric", month: "short", year, hour: "2-digit", minute: "2-digit", hour12: false });
}
