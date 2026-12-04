// What the HUD draws (Mission Planner's HUD right-click options). Read once
// per frame from the store, outside React.
import { definePrefs } from "./prefs";

export interface HudOptions {
  /** Speed tape value: ground or air speed. */
  speedSource: "ground" | "air";
  /** Altitude tape value: above home or above sea level. */
  altRef: "home" | "msl";
  headingTape: boolean;
  speedTape: boolean;
  altTape: boolean;
  pitchLadder: boolean;
  rollArc: boolean;
  climbBar: boolean;
  /** Mode name and AS/GS line, top left. */
  modeLine: boolean;
  battery: boolean;
  gps: boolean;
  /** EKF and vibration pills. */
  health: boolean;
  link: boolean;
  clock: boolean;
  waypoint: boolean;
  homeDist: boolean;
  /** The latest autopilot message, for 10 s. */
  messages: boolean;
}

export const HUD_DEFAULTS: HudOptions = {
  speedSource: "ground",
  altRef: "home",
  headingTape: true,
  speedTape: true,
  altTape: true,
  pitchLadder: true,
  rollArc: true,
  climbBar: true,
  modeLine: true,
  battery: true,
  gps: true,
  health: true,
  link: true,
  clock: true,
  waypoint: true,
  homeDist: true,
  messages: true,
};

export const useHudOptions = definePrefs<HudOptions>("hud", HUD_DEFAULTS);

/** The on/off items, in the order the drawer lists them. */
export const HUD_ITEMS = [
  "headingTape",
  "speedTape",
  "altTape",
  "pitchLadder",
  "rollArc",
  "climbBar",
  "modeLine",
  "battery",
  "gps",
  "health",
  "link",
  "clock",
  "waypoint",
  "homeDist",
  "messages",
] as const satisfies readonly (keyof HudOptions)[];
