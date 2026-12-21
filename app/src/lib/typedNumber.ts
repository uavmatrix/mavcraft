// A number while it is being typed.

export interface NumberLimits {
  min?: number;
  max?: number;
  /** Whole numbers only. */
  whole?: boolean;
}

/** The number in `text`, or null when it is empty, half typed ("-") or no number. */
function read(text: string, whole?: boolean): number | null {
  const s = text.trim().replace(",", ".");
  // Number("") is 0: a cleared field must not read as zero.
  if (s === "") return null;
  const v = Number(s);
  return Number.isFinite(v) ? (whole ? Math.round(v) : v) : null;
}

/** The value to take over while typing: none while it is outside the limits,
 *  since "9" may be on its way to "950". */
export function typedNumber(text: string, { min = -Infinity, max = Infinity, whole }: NumberLimits): number | null {
  const v = read(text, whole);
  return v !== null && v >= min && v <= max ? v : null;
}

/** The value to take over when the field is left: held inside the limits. */
export function leftNumber(text: string, { min = -Infinity, max = Infinity, whole }: NumberLimits): number | null {
  const v = read(text, whole);
  return v === null ? null : Math.min(max, Math.max(min, v));
}
