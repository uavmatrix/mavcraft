// Where a gadget (or group) goes in the Gadgets window, and how big the window
// has to be for it. Sizes are CSS pixels, as gadgets are laid out in.
import { clampInto, freeSpot, type Bounds, type Rect } from "./placement";

/** Margin around gadgets in the board window, and room for its toolbar. */
export const PAD = 12;
export const BAR = 44;

/**
 * The first free spot for a `w` x `h` item in a window of `size` holding
 * `taken`. Without one the window has to grow (`grow`): downwards, or to the
 * side too when the screen (`max`) is full in height. On a full screen the
 * item stays inside the window, over others, rather than out of sight.
 */
export function boardSpot(w: number, h: number, taken: Rect[], size: Bounds, max: Bounds): { x: number; y: number; grow?: Bounds } {
  // The area gadgets go in starts below the toolbar, inside the margin.
  const inner = (b: Bounds) => ({ w: b.w - PAD * 2, h: b.h - BAR - PAD });
  const others = taken.map((r) => ({ ...r, x: r.x - PAD, y: r.y - BAR }));
  const want = { x: 0, y: 0, w, h };
  const find = (b: Bounds) => {
    const area = inner(b);
    const r = w <= area.w && h <= area.h ? freeSpot(want, others, area, PAD) : null;
    return r && { x: r.x + PAD, y: r.y + BAR };
  };
  const here = find(size);
  if (here) return here;
  const full = { w: Math.max(size.w, max.w), h: Math.max(size.h, max.h) };
  const bottom = Math.max(0, ...others.map((r) => r.y + r.h + PAD));
  const taller = { w: Math.min(full.w, Math.max(size.w, w + PAD * 2)), h: Math.min(full.h, Math.max(size.h, BAR + bottom + h + PAD)) };
  const below = find(taller);
  if (below) return { ...below, grow: taller };
  const side = find(full);
  if (side) return { ...side, grow: { w: Math.max(size.w, side.x + w + PAD), h: Math.max(size.h, side.y + h + PAD) } };
  const over = clampInto({ ...want, y: bottom }, inner(taller));
  return { x: over.x + PAD, y: over.y + BAR, ...(taller.w > size.w || taller.h > size.h ? { grow: taller } : {}) };
}
