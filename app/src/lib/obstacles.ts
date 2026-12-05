// Readouts along the bottom of the Fly view (the telemetry strip, the
// heading-line legend) register their boxes here, so the on-screen joystick
// can step around them instead of covering them.
import { useEffect, useLayoutEffect, useReducer, type RefObject } from "react";
import { create } from "zustand";

/** A box in window (client) coordinates. */
export type Box = { left: number; top: number; right: number; bottom: number };

export const useObstacles = create<{ boxes: Record<string, Box> }>(() => ({ boxes: {} }));

function publish(key: string, el: HTMLElement | null) {
  const r = el?.getBoundingClientRect();
  const box = r && r.width > 0 ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
  const { boxes } = useObstacles.getState();
  const old = boxes[key];
  if (!box && !old) return;
  if (box && old && (Object.keys(box) as (keyof Box)[]).every((k) => Math.abs(old[k] - box[k]) < 0.5)) return;
  const next = { ...boxes };
  if (box) next[key] = box;
  else delete next[key];
  useObstacles.setState({ boxes: next });
}

/** Register `ref`'s element as something the joystick must not cover. */
export function useObstacle(key: string, ref: RefObject<HTMLElement | null>) {
  const [, relayout] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => publish(key, ref.current));
  useEffect(() => {
    window.addEventListener("resize", relayout);
    return () => {
      window.removeEventListener("resize", relayout);
      publish(key, null);
    };
  }, [key]);
}

/**
 * The lowest edge (`bottom`, px up from `floor`, the container's lower edge in
 * client coordinates) at which an item spanning `x0..x1` with height `h`
 * clears every box by `gap` px. Returns `bottom` when nothing is in the way.
 */
export function clearOf(boxes: Box[], floor: number, x0: number, x1: number, bottom: number, h: number, gap = 8): number {
  let b = bottom;
  for (let pass = 0; pass <= boxes.length; pass++) {
    let moved = false;
    for (const box of boxes) {
      const yBottom = floor - b;
      const yTop = yBottom - h;
      const overlapX = x0 < box.right + gap && x1 > box.left - gap;
      const overlapY = yTop < box.bottom + gap && yBottom > box.top - gap;
      if (overlapX && overlapY) {
        b = floor - box.top + gap;
        moved = true;
      }
    }
    if (!moved) break;
  }
  return b;
}
