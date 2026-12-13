// Every Setup page id, in one place outside the view, so code that names a
// page (page windows, the saved layout) can check it without loading Setup.
import { HARDWARE_PAGES } from "./hardware";
import { HELI_PAGES } from "./heli";

export const TUNING_PAGES = ["tuningInitial", "tuning", "tuningExt", "tuningGraph", "tuningNotch"] as const;
export type TuningPage = (typeof TUNING_PAGES)[number];

export const SETUP_PAGES = ["frame", "modes", "accel", "compass", "compassmot", "radio", "joystick", "motors", "esc", "failsafe", "arming", ...HELI_PAGES, "rtk", "tracker", ...HARDWARE_PAGES, ...TUNING_PAGES] as const;
export type SetupPage = (typeof SETUP_PAGES)[number];

export const isSetupPage = (p: unknown): p is SetupPage => typeof p === "string" && (SETUP_PAGES as readonly string[]).includes(p);
