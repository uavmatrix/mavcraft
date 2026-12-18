// Small pop-out windows (the Fleet and Messages panels and the telemetry strip on their own) are
// mostly rows that already show what changed: "Egeland is now the active
// vehicle" is the ACTIVE tag on its row, a PreArm text is on the row too.
// Pop-ups there only covered the rows, so these windows keep just the safety
// alarms (failsafes, battery critical, link lost…) and errors from what was
// done in the window, and show them in a slim strip under the rows
// (components/AlarmStrip.tsx) instead of over them. The main window and the
// other pop-outs (HUD, video, map) are unchanged.
import { WINDOW, type WindowInfo } from "./popout";
import { isSafety } from "./silence";
import type { Source } from "./messageLog";

/** Page windows that get the slim alarm strip instead of pop-ups. */
export const SLIM_PAGES: readonly string[] = ["fleet", "messages", "telemetry"];

export const isSlimWindow = (w: WindowInfo): boolean => w.kind === "page" && SLIM_PAGES.includes(w.page ?? "");

/** This window shows only alarms, in a strip. */
export const SLIM = isSlimWindow(WINDOW);

/**
 * Does a pop-up still show in a slim window? Safety alarms always (flagged
 * by their producer, or recognised by isSafety); other
 * errors only when the app raised them (a refused command from this window),
 * not autopilot texts or alert rules, which the rows and Messages list.
 */
export function keepInSlim(severity: number, text: string, source: Source = "app", alarm = false): boolean {
  // `alarm`: the producer says it is one (link lost, battery, alert rules), in any language.
  if (alarm || isSafety(severity, text)) return true;
  return severity <= 3 && (source === "app" || source === "command");
}
