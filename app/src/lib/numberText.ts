// Numbers as typed in a settings field.

/** The number in `text` (decimal point or comma), or null when it is empty or no number. */
export function parseNumberText(text: string): number | null {
  const s = text.trim().replace(",", ".");
  // Number("") is 0: a field that was cleared must never read as zero.
  if (s === "") return null;
  const v = Number(s);
  return isFinite(v) ? v : null;
}

/**
 * One press of − or +: `from` moved by `d` and held inside min..max, or null
 * when there is nothing to change. A value already outside the range is never
 * moved the other way than the button says.
 */
export function stepNumber(from: number, d: number, min = -Infinity, max = Infinity): number | null {
  const v = Math.min(max, Math.max(min, +(from + d).toFixed(4)));
  return d > 0 ? (v > from ? v : null) : v < from ? v : null;
}
