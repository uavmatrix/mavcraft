/**
 * Which rows of a long, evenly spaced list to render: the ones in view plus
 * `overscan` above and below. Rendering every row (over a thousand parameters,
 * each with an input or a drop-down of named values) made a page take
 * hundreds of milliseconds to open.
 */
export function rowWindow(scrollTop: number, viewH: number, rowH: number, count: number, overscan = 30): { start: number; end: number } {
  const h = rowH > 0 ? rowH : 24;
  // Not laid out yet: the first screenful or so.
  const view = viewH > 0 ? viewH : 60 * h;
  const start = Math.max(0, Math.min(count, Math.floor(Math.max(0, scrollTop) / h) - overscan));
  const end = Math.max(start, Math.min(count, Math.ceil((Math.max(0, scrollTop) + view) / h) + overscan));
  return { start, end };
}
