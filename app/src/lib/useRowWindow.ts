// A long table that draws only the rows in view. Every row is as high as the
// first one (measured, since it follows the text size); the room of the rows
// left out is padding above and below, so the scroll bar stays true.
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { rowWindow } from "./rowWindow";

/** Up to this many rows are simply all drawn. */
const ALL = 60;
/** Rows drawn outside the view on each side, so a scroll step never shows a gap. */
const EXTRA = 12;

export function useRowWindow(count: number) {
  const box = useRef<HTMLDivElement>(null);
  const [scrollerEl, setScroller] = useState<HTMLElement | null>(null);
  const [rowH, setRowH] = useState(31);
  const [range, setRange] = useState(() => rowWindow(0, 600, 31, count, EXTRA));

  /** The first row now drawn. */
  const drawn = useRef(0);

  const look = useCallback(() => {
    const el = box.current;
    if (!scrollerEl || !el) return;
    const h = el.firstElementChild?.getBoundingClientRect().height || 31;
    const past = scrollerEl.getBoundingClientRect().top - el.getBoundingClientRect().top;
    // In steps of a few rows, so scrolling doesn't draw anew for each one.
    const step = h * (EXTRA / 2);
    const next = rowWindow(Math.min(count * h, Math.floor(past / step) * step), scrollerEl.clientHeight + step, h, count, EXTRA);
    // A field being typed in is about to go: leaving it keeps what was typed.
    const at = document.activeElement;
    if (count > ALL && at instanceof HTMLElement && at !== el && el.contains(at)) {
      const n = drawn.current + [...el.children].findIndex((row) => row.contains(at));
      if (n < next.start || n >= next.end) at.blur();
    }
    setRowH(h);
    setRange((r) => (r.start === next.start && r.end === next.end ? r : next));
  }, [scrollerEl, count]);

  useLayoutEffect(() => {
    if (!scrollerEl) return;
    look();
    scrollerEl.addEventListener("scroll", look, { passive: true });
    const ro = new ResizeObserver(look);
    ro.observe(scrollerEl);
    return () => {
      scrollerEl.removeEventListener("scroll", look);
      ro.disconnect();
    };
  }, [scrollerEl, look]);

  // Rows added or taken away since the last look: never past the end.
  const to = count <= ALL ? count : Math.min(range.end, count);
  const from = count <= ALL ? 0 : Math.min(range.start, to);
  drawn.current = from;
  return { box, scroller: setScroller, from, to, above: from * rowH, below: (count - to) * rowH };
}
