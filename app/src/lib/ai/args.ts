// Checks for numbers the AI model passes to tools.

/** A model-supplied count: a whole number from 1 to max, or the default when missing or not a number.
 * Without the floor, -5 turned slice(-limit) into slice(5) and returned almost everything. */
export function countArg(raw: unknown, dflt: number, max: number, min = 1): number {
  const n = Math.floor(Number(raw));
  if (raw === undefined || raw === null || raw === "" || !Number.isFinite(n)) return dflt;
  return Math.min(Math.max(n, min), max);
}
