// Map and HUD tags next to icons (ADS-B traffic on the 3D map and the HUD's
// synthetic vision) that keep out of each other's way and inside the view:
// each tag goes right of its icon, else left, else a line up or down; one
// that fits nowhere is hidden (its icon stays). Nearer ones are placed first.

export interface TagItem {
  /** The icon's centre on screen. */
  x: number;
  y: number;
  /** The tag's size. */
  w: number;
  h: number;
}

export interface TagSpot {
  side: "right" | "left";
  /** Shift up (negative) or down from the icon's centre line. */
  dy: number;
  show: boolean;
}

type Rect = { x: number; y: number; w: number; h: number };
const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/**
 * Where each tag goes, in the order given (put the nearest first). `gap` is
 * the distance from the icon's centre to the tag, `icon` the icon's size:
 * tags keep off every icon too.
 */
export function declutterTags(items: TagItem[], view: { w: number; h: number }, gap = 14, icon = 22): TagSpot[] {
  const icons: Rect[] = items.map((it) => ({ x: it.x - icon / 2, y: it.y - icon / 2, w: icon, h: icon }));
  const taken: Rect[] = [];
  return items.map((it, i) => {
    const step = it.h + 2;
    const tries: [TagSpot["side"], number][] = [
      ["right", 0],
      ["left", 0],
      ["right", -step],
      ["right", step],
      ["left", -step],
      ["left", step],
    ];
    for (const [side, dy] of tries) {
      const r = { x: side === "right" ? it.x + gap : it.x - gap - it.w, y: it.y - it.h / 2 + dy, w: it.w, h: it.h };
      if (r.x < 0 || r.y < 0 || r.x + r.w > view.w || r.y + r.h > view.h) continue;
      if (taken.some((t) => overlap(r, t)) || icons.some((c, j) => j !== i && overlap(r, c))) continue;
      taken.push(r);
      return { side, dy, show: true };
    }
    return { side: "right", dy: 0, show: false };
  });
}
