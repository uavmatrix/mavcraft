/** Cells guessed per battery, and since when its voltage has called for more. */
const guessed = new Map<string, { n: number; more: number | null }>();

/** More cells than guessed count once the voltage has held this long, not on a spike. */
const HOLD_MS = 3000;

/**
 * How many cells battery `id` has, guessed from `v` volts with 4.2 V as full.
 * A pack only goes down in use, so the guess never does: 21 V on a pack that
 * showed 25 V is a low 6S, not a full 5S. `off`: the pack may be swapped now.
 */
export function guessCells(id: string, v: number, off: boolean, now: number): number {
  const n = Math.max(1, Math.ceil(v / 4.25));
  const g = guessed.get(id);
  if (!g || off) {
    guessed.set(id, { n, more: null });
    return n;
  }
  if (n <= g.n) g.more = null;
  else if (now - (g.more ??= now) >= HOLD_MS) Object.assign(g, { n, more: null });
  return g.n;
}

export const forgetPacks = () => guessed.clear();
