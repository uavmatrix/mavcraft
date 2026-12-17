// Pop-ups at the bottom of the Fly view sit above the Messages strip, and above
// the HUD's own controls at the bottom (a sub's mode bar, lights and status
// cards on the main-view HUD): a leak or other alarm must not cover Surface.

/** Blockers that stay at the bottom of the view and that pop-ups go above. */
const BELOW = ["subLights", "subModes", "subStatus"];

/**
 * The pop-up stack's `bottom`, px from the bottom of a `viewH` px window:
 * `base` (just above the Messages strip), or higher when one of the bottom
 * controls (window coordinates) reaches above that.
 */
export function toastBottom(base: number, viewH: number, blockers: Record<string, { top: number } | undefined>, gap = 8): number {
  let bottom = base;
  for (const k of BELOW) {
    const b = blockers[k];
    if (b) bottom = Math.max(bottom, viewH - b.top + gap);
  }
  return bottom;
}
