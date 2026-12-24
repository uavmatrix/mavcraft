import type { Spot } from "./gadgetGroups";

/** Whether a press on a grip has moved far enough to be a drag, not a click. */
export const isDrag = (dx: number, dy: number) => Math.hypot(dx, dy) >= 4;

/**
 * What a finished resize stores. A gadget shown aside for now (a drawer covers
 * its own spot) keeps that spot; one shown at its spot moves only as far as
 * its new size needs (`settle`).
 */
export function resizePatch(own: Spot, shown: Spot, size: { w: number; h: number }, settle: (at: Spot & { w: number; h: number }) => Spot): { w: number; h: number; x?: number; y?: number } {
  const { w, h } = size;
  if (shown.x !== own.x || shown.y !== own.y) return { w, h };
  const p = settle({ x: own.x, y: own.y, w, h });
  return { w, h, x: Math.round(p.x), y: Math.round(p.y) };
}
