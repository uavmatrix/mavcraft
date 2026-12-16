// The Plan view's mission table is a full-width dock along the bottom of the window,
// in front of the right tab rail. The rail and the drawers stop above it, so nothing
// hides a column of the table and the tab chips stay in view.
import { createContext, useContext } from "react";
import { useApp } from "./store";

/** Height of the dock's toolbar: all that shows while the table is collapsed. */
export const PLAN_HEADER_H = 30;

/** Height the mission dock takes at the bottom of the window (0 outside the Plan view). */
export function usePlanDockH(): number {
  return useApp((s) => (s.view !== "plan" ? 0 : s.settings.planOpen ? s.settings.planH : PLAN_HEADER_H));
}

/** The app's root box, so the dock can be portalled above the rail. */
export const AppRoot = createContext<HTMLElement | null>(null);
export const useAppRoot = () => useContext(AppRoot);
