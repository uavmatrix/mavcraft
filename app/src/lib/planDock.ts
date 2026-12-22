// The Plan view's mission table is a full-width dock along the bottom of the window,
// in front of the right tab rail. The rail and the drawers stop above it, so nothing
// hides a column of the table and the tab chips stay in view.
import { createContext, useContext, useSyncExternalStore } from "react";
import { useApp } from "./store";

/** Height of the dock's toolbar: all that shows while the table is collapsed. */
export const PLAN_HEADER_H = 30;

/** Room the List layout needs: the map, the waypoint list beside it and the height profile under it. */
const LIST_MIN = { w: 1080, h: 600 };
const roomy = () => typeof window !== "undefined" && window.innerWidth >= LIST_MIN.w && window.innerHeight >= LIST_MIN.h;
const onResize = (cb: () => void) => {
  window.addEventListener("resize", cb);
  return () => window.removeEventListener("resize", cb);
};
/** Whether the window is big enough for the List layout; smaller ones always get the table. */
export const useListFits = () => useSyncExternalStore(onResize, roomy, roomy);
/** The Plan view shows the List layout: picked, and it fits. */
export function usePlanList(): boolean {
  const fits = useListFits();
  return useApp((s) => s.settings.planMode === "list") && fits;
}

/** Height the mission dock takes at the bottom of the window (0 outside the Plan view, and in its List layout). */
export function usePlanDockH(): number {
  const list = usePlanList();
  return useApp((s) => (s.view !== "plan" || list ? 0 : s.settings.planOpen ? s.settings.planH : PLAN_HEADER_H));
}

/** The app's root box, so the dock can be portalled above the rail. */
export const AppRoot = createContext<HTMLElement | null>(null);
export const useAppRoot = () => useContext(AppRoot);
