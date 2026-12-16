/** Widest a rail label may be, in CSS px. */
export const LABEL_W = 50;
/** Smallest font a rail label shrinks to before it ends in "…". */
export const LABEL_MIN_PX = 7;

/**
 * The font size (px) that fits a label measured `need` px wide at `base` px
 * into LABEL_W, or null when it already fits. Aims 2 px short, since glyph
 * widths don't scale exactly with the font size, and never goes below
 * LABEL_MIN_PX.
 */
export function railLabelPx(base: number, need: number): number | null {
  if (!(need > LABEL_W) || !(base > 0)) return null;
  return Math.max(LABEL_MIN_PX, Math.floor((base * (LABEL_W - 2) * 10) / need) / 10);
}
