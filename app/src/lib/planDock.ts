// The Plan view's mission table is a full-width dock along the bottom of the window,
// above the status bar. The drawers stop above it, so nothing hides a column of the table.
import { createContext, useContext, useSyncExternalStore } from "react";
import { isMobile, isPhone } from "./platform";
import { useApp } from "./store";

/** Height of the dock's toolbar: all that shows while the table is collapsed. */
export const PLAN_HEADER_H = isMobile ? 40 : 30;

/** Height of the open dock. A phone always keeps part of its short screen for the map. */
export const planOpenH = (planH: number) => (isPhone ? Math.min(planH, Math.round(window.innerHeight * 0.55)) : planH);

/** Room the full layout needs: tools on the map, and the height profile or the table under it. */
const ROOMY = { w: 1080, h: 600 };
const roomy = () => typeof window !== "undefined" && window.innerWidth >= ROOMY.w && window.innerHeight >= ROOMY.h;
const onResize = (cb: () => void) => {
  window.addEventListener("resize", cb);
  return () => window.removeEventListener("resize", cb);
};
/** Whether the window is big enough for the full Plan layout; smaller ones get the table in a dock. */
export const usePlanRoomy = () => useSyncExternalStore(onResize, roomy, roomy);

/** Narrower than this, Plan's bar doesn't fit a tablet held upright or sharing its screen, px. */
const SWIPE_W = 900;
export const swipesBar = (w: number, phone = isPhone, mobile = isMobile): boolean => phone || (mobile && w < SWIPE_W);
const swipes = () => swipesBar(typeof window === "undefined" ? 1280 : window.innerWidth);
/** Plan's bar scrolls sideways, what matters most first, instead of squeezing: on a phone, and on a tablet as narrow as one. */
export const usePlanSwipes = () => useSyncExternalStore(onResize, swipes, swipes);

/** Height the mission dock takes at the bottom of the window (0 outside the Plan view, and in the full layout, where nothing docks). */
export function usePlanDockH(): number {
  const full = usePlanRoomy();
  return useApp((s) => (s.view !== "plan" || full ? 0 : s.settings.planOpen ? planOpenH(s.settings.planH) : PLAN_HEADER_H));
}

/** The app's root box, so the dock can be portalled in front of the drawers. */
export const AppRoot = createContext<HTMLElement | null>(null);
export const useAppRoot = () => useContext(AppRoot);
