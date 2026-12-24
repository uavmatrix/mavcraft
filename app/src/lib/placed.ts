import type { CSSProperties } from "react";

/**
 * Where a popover is drawn: at `pos`, or unseen until it has been measured.
 * Unseen, not `visibility: hidden`: a hidden field can't take the focus, so
 * its `autoFocus` was lost and the keys went to the app's shortcuts instead.
 */
export function placedAt(pos: { x: number; y: number } | null): CSSProperties {
  return pos ? { left: pos.x, top: pos.y } : { left: 0, top: 0, opacity: 0, pointerEvents: "none" };
}
