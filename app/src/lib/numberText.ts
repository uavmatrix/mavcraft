// Numbers as typed in a settings field.

/** Digits in groups of three: 5,000 or 5.000 or 5 000 or 5'000. */
const GROUPED = /^[1-9]\d{0,2}(?:([.,'’\s])\d{3})(?:\1\d{3})*$/;

/**
 * The number in `text` (decimal point or comma), or null when it is empty or no
 * number. `large`: the field holds whole numbers in the thousands (mAh), so
 * "5,000" is five thousand there and not five.
 */
export function parseNumberText(text: string, large = false): number | null {
  const typed = text.trim();
  const s = large && GROUPED.test(typed) ? typed.replace(/\D/g, "") : typed.replace(",", ".");
  // Number("") is 0: a field that was cleared must never read as zero.
  if (s === "") return null;
  const v = Number(s);
  return isFinite(v) ? v : null;
}

/**
 * A height, distance or speed as typed, or null. "1,500" could be one and a
 * half or fifteen hundred, and as a height the wrong one is dangerous: null.
 */
export function parseMeasureText(text: string): number | null {
  const typed = text.trim();
  return typed.includes(",") && GROUPED.test(typed) ? null : parseNumberText(typed);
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
