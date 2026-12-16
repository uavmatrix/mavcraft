/** Latitude where Web Mercator ends: the world is a square between the two poles of this. */
export const WORLD_LAT = 85.0511287798;

/**
 * Smallest zoom at which the Mercator world (256 px at zoom 0, doubling per level)
 * covers a view of this size. Zooming out past it would show empty space above,
 * below or beside the world. The larger side is used so both directions fill.
 */
export function minZoomFor(width: number, height: number): number {
  const side = Math.max(width, height);
  if (!(side > 0)) return 0;
  return Math.max(0, Math.ceil(Math.log2(side / 256)));
}
