// Where a card goes beside a point on the map: level with it, on the side where
// it covers fewest other points, and always whole inside the map.

export interface Placed {
  left: number;
  top: number;
  side: "left" | "right";
  /** From the card's edge to the point; null when the point is out of view or under the card. */
  line: { x1: number; x2: number; y: number } | null;
}

/** Between the point's middle and the card. */
const GAP = 40;
const EDGE = 8;
/** From the card's top to the line that points at it. */
const DROP = 26;

export function besideOf(
  p: { x: number; y: number } | null,
  card: { w: number; h: number },
  /** `left`, `right`: room taken at the sides (the tools). */
  map: { w: number; h: number; left: number; right: number },
  others: { x: number; y: number }[],
  /** The side it is on already: it stays there while it fits, so it doesn't jump about as the map moves. */
  keep?: "left" | "right",
): Placed {
  const [min, max] = [map.left + EDGE, Math.max(map.left + EDGE, map.w - map.right - card.w - EDGE)];
  const clampTop = (y: number) => Math.max(EDGE, Math.min(map.h - card.h - EDGE, y));
  if (!p) return { left: max, top: clampTop(0), side: "right", line: null };
  const top = clampTop(p.y - DROP - card.h * 0.2);
  const at = { left: p.x - GAP - card.w, right: p.x + GAP };
  const fits = { left: at.left >= min, right: at.right <= max };
  const covered = (x: number) => others.filter((o) => o.x > x - 14 && o.x < x + card.w + 14 && o.y > top - 14 && o.y < top + card.h + 14).length;
  let side = keep && fits[keep] ? keep : undefined;
  if (!side) side = fits.left !== fits.right ? (fits.left ? "left" : "right") : fits.left ? (covered(at.left) <= covered(at.right) ? "left" : "right") : p.x - min > max + card.w - p.x ? "left" : "right";
  const left = Math.max(min, Math.min(max, at[side]));
  const edge = side === "left" ? left + card.w : left;
  const inView = p.x > 0 && p.x < map.w && p.y > top + 6 && p.y < top + card.h - 6;
  const clear = side === "left" ? p.x - edge > 16 : edge - p.x > 16;
  return { left, top, side, line: inView && clear ? { x1: edge, x2: p.x + (side === "left" ? -15 : 15), y: p.y } : null };
}
