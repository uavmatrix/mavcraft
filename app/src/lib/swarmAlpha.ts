// The swarm alpha notice: whether the user chose "Do not show again".
// Saved under `mavcraft.swarmAlpha` like the other settings areas.
import { definePrefs } from "./prefs";

export interface SwarmAlphaPrefs {
  /** The user ticked "Do not show again". */
  hide: boolean;
}

export const useSwarmAlpha = definePrefs<SwarmAlphaPrefs>("swarmAlpha", { hide: false });
