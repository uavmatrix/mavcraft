// Where the 3D drone's labels go: in rows above and under it, each near the
// part it points at, never over each other. Pure (tested).

export interface LabelSpot {
  id: string;
  /** The label's start edge and the end of its line, px. */
  left: number;
  top: number;
  lineX: number;
  lineY: number;
  above: boolean;
}

/**
 * `parts`: where each part is on the screen. Labels are `lw` wide and `lh`
 * high. As many rows as needed above and below, the outer ones first filled
 * from the parts nearest to the edge. `inner` is the drone itself: the rows
 * stand just outside it, not at the far edges of a tall stage.
 */
export function placeLabels(parts: { id: string; x: number; y: number }[], o: { w: number; h: number; lw: number; lh: number; margin: number; under?: string[]; inner?: { top: number; bottom: number } }): LabelSpot[] {
  if (!parts.length) return [];
  const perRow = Math.max(1, Math.floor((o.w - 2 * o.margin) / o.lw));
  const byY = [...parts].sort((a, b) => a.y - b.y);
  const half = Math.ceil(parts.length / 2);
  const under = new Set(o.under ?? []);
  const above = byY.filter((p) => !under.has(p.id)).slice(0, half);
  const below = byY.filter((p) => !above.includes(p));
  const out: LabelSpot[] = [];
  const side = (list: typeof parts, up: boolean) => {
    const rows = Math.ceil(list.length / perRow);
    const [GAP, all] = [36, rows * o.lh];
    const first = up ? Math.max(o.margin, (o.inner?.top ?? 0) - GAP - all) : Math.min(o.h - o.margin - all, (o.inner?.bottom ?? o.h) + GAP);
    const sorted = [...list].sort((a, b) => a.x - b.x);
    for (let r = 0; r < rows; r++) {
      // Dealt like cards, so each row reaches from side to side.
      const row = sorted.filter((_, i) => i % rows === r);
      const step = (o.w - 2 * o.margin) / row.length;
      let min = o.margin;
      row.forEach((p, i) => {
        // Beside its part when there is room, so the lines fan out and don't cross.
        const want = p.x < o.w / 2 ? p.x - o.lw * 0.75 : p.x + o.lw * 0.1;
        const max = o.w - o.margin - o.lw * (row.length - i);
        const left = Math.max(min, Math.min(want, max, o.margin + step * (i + 1) - o.lw + step * 0.5));
        min = left + o.lw;
        const top = first + r * o.lh;
        out.push({ id: p.id, left, top, lineX: left + 1, lineY: up ? top + o.lh - 8 : top - 2, above: up });
      });
    }
  };
  side(above, true);
  side(below, false);
  return out;
}
