// Where the Fly view's telemetry strip sits, so overlays at the bottom of the
// view (the on-screen joystick) can step around it instead of covering it.
import { create } from "zustand";

/** The strip's box in Fly view coordinates, with the view's size. */
export type StripBox = { left: number; top: number; width: number; height: number; viewW: number; viewH: number };

export const useTeleStrip = create<{ box: StripBox | null }>(() => ({ box: null }));

export function publishStrip(el: HTMLElement | null) {
  const parent = el?.offsetParent as HTMLElement | null;
  const box: StripBox | null =
    el && parent
      ? { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight, viewW: parent.clientWidth, viewH: parent.clientHeight }
      : null;
  const old = useTeleStrip.getState().box;
  const same = old && box && (Object.keys(box) as (keyof StripBox)[]).every((k) => Math.abs(old[k] - box[k]) < 0.5);
  if (same || (!old && !box)) return;
  useTeleStrip.setState({ box });
}

/**
 * How far above the bottom edge (`base`, in px from the view's bottom) an item
 * spanning `x0..x1` with height `h`, normally `bottom` px up, has to sit so it
 * clears the strip with `gap` px to spare. Returns `bottom` when there is no clash.
 */
export function clearStrip(box: StripBox | null, base: number, x0: number, x1: number, bottom: number, h: number, gap = 8): number {
  if (!box) return bottom;
  const yBottom = box.viewH - base - bottom; // item's lower edge, from the top
  const yTop = yBottom - h;
  const overlapX = x0 < box.left + box.width + gap && x1 > box.left - gap;
  const overlapY = yTop < box.top + box.height + gap && yBottom > box.top - gap;
  if (!overlapX || !overlapY) return bottom;
  return Math.max(bottom, box.viewH - base - box.top + gap);
}
