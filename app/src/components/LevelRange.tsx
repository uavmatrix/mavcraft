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
  return (
    <div className={`inline-flex flex-wrap justify-end items-center gap-1.5 min-w-0 ${opts.className ?? ""}`} role="radiogroup" aria-label={opts.ariaLabel} data-level-range>
      <div className="seg">{levels.map((o, i) => button(o, i))}</div>
      {opts.off !== undefined && <div className="seg">{button(opts.off, null)}</div>}
    </div>
  );
}
