// Every Setup page id, in one place outside the view, so code that names a
// page (page windows, the saved layout) can check it without loading Setup.
import { HARDWARE_PAGES } from "./hardware";
import { HELI_PAGES } from "./heli";

export const TUNING_PAGES = ["tuningInitial", "tuning", "tuningExt", "tuningGraph", "tuningNotch"] as const;
export type TuningPage = (typeof TUNING_PAGES)[number];

/** QuadPlane pages: the VTOL question, loop rate, first hover and VTOL Quicktune. */
export const VTOL_PAGES = ["vtol", "loopRate", "firstHover", "quicktune"] as const;

/** Fixed-wing ArduPlane pages: the return altitude, the control surface check and AUTOTUNE. */
export const PLANE_PAGES = ["rtl", "surfaces", "planeAutotune"] as const;

export const SETUP_PAGES = ["frame", ...VTOL_PAGES, "modes", "accel", "compass", "compassmot", "radio", "joystick", "motors", "esc", "surfaces", "failsafe", "rtl", "arming", ...HELI_PAGES, "rtk", "tracker", ...HARDWARE_PAGES, ...TUNING_PAGES, "planeAutotune"] as const;
export type SetupPage = (typeof SETUP_PAGES)[number];

export const isSetupPage = (p: unknown): p is SetupPage => typeof p === "string" && (SETUP_PAGES as readonly string[]).includes(p);
