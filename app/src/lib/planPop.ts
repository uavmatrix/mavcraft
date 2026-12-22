// Which way the Plan toolbar's lists open: up from the toolbar under the map
// (Table layout), or down from the bar over it (List layout).
import { createContext, useContext } from "react";

export const PlanPopDown = createContext(false);
/** Classes that place a list on the free side of its button. */
export const usePopSide = () => (useContext(PlanPopDown) ? "top-full mt-1" : "bottom-full mb-1");
/** The same for a list placed on the screen itself, from its button's box. */
export function popStyle(down: boolean, r: DOMRect): { top?: number; bottom?: number; maxHeight: number } {
  return down
    ? { top: r.bottom + 4, maxHeight: Math.max(80, window.innerHeight - r.bottom - 16) }
    : { bottom: window.innerHeight - r.top + 4, maxHeight: Math.max(80, Math.min(window.innerHeight * 0.6, r.top - 12)) };
}
