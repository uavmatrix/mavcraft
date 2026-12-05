// The beta startup notice: whether the user chose "Do not show again".
// Saved under `oxide.beta` like the other settings areas.
import { definePrefs } from "./prefs";

export interface BetaPrefs {
  /** The user ticked "Do not show again". */
  hide: boolean;
}

export const useBeta = definePrefs<BetaPrefs>("beta", { hide: false });
