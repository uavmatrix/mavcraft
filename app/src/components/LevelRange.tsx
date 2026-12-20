// "From this level and up" picker. The picked level is solid orange and every
// level above it, which is included too, gets a light orange tint, so "Info"
// reads as "Info, Warning and Critical" rather than "only Info". An off
// choice ("Never") sits apart on the right, since it is not part of the range.
import type { ReactNode } from "react";

export function levelRange<T extends string>(
  value: T,
  levels: readonly T[],
  label: (v: T) => ReactNode,
  set: (v: T) => void,
  opts: { off?: T; ariaLabel?: string; className?: string } = {},
) {
  const at = levels.indexOf(value);
  const button = (o: T, i: number | null) => {
    const on = value === o;
    const inRange = i !== null && at >= 0 && i > at;
    return (
      <button key={o} type="button" role="radio" aria-checked={on} data-on={on} data-in={inRange || undefined} onClick={() => set(o)}>
        {label(o)}
      </button>
    );
  };
  // With an off choice the two groups may wrap onto two lines in a narrow
  // row; a single group keeps its size (it can't wrap, it would be clipped).
  const wrap = opts.off !== undefined ? "flex-wrap justify-end min-w-0" : "shrink-0";
  return (
    <div className={`inline-flex items-center gap-1.5 ${wrap} ${opts.className ?? ""}`} role="radiogroup" aria-label={opts.ariaLabel} data-level-range>
      <div className="seg">{levels.map((o, i) => button(o, i))}</div>
      {opts.off !== undefined && <div className="seg">{button(opts.off, null)}</div>}
    </div>
  );
}
