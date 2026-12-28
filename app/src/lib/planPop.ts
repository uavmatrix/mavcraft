// Which way the Plan toolbar's lists open: up from the toolbar under the map
// (Table layout), or down from the bar over it (List layout).
import { createContext } from "react";

export const PlanPopDown = createContext(false);
/** Where a list `width` wide starts so that all of it is on the screen: at its button when there is room. */
export const popLeft = (r: { left: number }, width: number, screen = window.innerWidth) => Math.max(4, Math.min(r.left, screen - width - 4));
/** The same for a list placed on the screen itself, from its button's box. */
export function popStyle(down: boolean, r: DOMRect): { top?: number; bottom?: number; maxHeight: number } {
  return down
    ? { top: r.bottom + 4, maxHeight: Math.max(80, window.innerHeight - r.bottom - 16) }
    : { bottom: window.innerHeight - r.top + 4, maxHeight: Math.max(80, Math.min(window.innerHeight * 0.6, r.top - 12)) };
}
