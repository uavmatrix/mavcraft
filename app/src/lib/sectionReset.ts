// What a settings section's "Reset to defaults" changes (components/ResetSection.tsx).

/** The `keys` of `from`. */
export function pickKeys<T extends object>(from: T, keys: readonly (keyof T)[]): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) out[k] = from[k];
  return out;
}

const same = (a: unknown, b: unknown) => Object.is(a ?? null, b ?? null) || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The values now of what a reset to `to` would change: empty when everything is at `to`, and what an undo writes back. */
export function diffFrom<T extends object>(now: T, to: Partial<T>): Partial<T> {
  const out: Partial<T> = {};
  for (const k of Object.keys(to) as (keyof T)[]) if (!same(now[k], to[k])) out[k] = now[k];
  return out;
}
