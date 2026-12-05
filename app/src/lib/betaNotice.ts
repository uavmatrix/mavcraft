// The beta startup notice: whether the user chose "Do not show again".
// Saved under `mavcraft.beta` like the other settings areas.
import { create } from "zustand";
import { definePrefs } from "./prefs";

export interface BetaPrefs {
  /** The user ticked "Do not show again". */
  hide: boolean;
}

export const useBeta = definePrefs<BetaPrefs>("beta", { hide: false });

/** The notice was closed in this launch; the update dialog waits for it. */
export const useBetaClosed = create<{ closed: boolean }>(() => ({ closed: false }));

/** True while the beta notice may still be on screen (not hidden for good, not closed). */
export function betaNoticePending(hide: boolean, closed: boolean): boolean {
  return !hide && !closed;
}
