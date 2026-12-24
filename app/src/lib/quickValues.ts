// Quick values gadget: a grid of big numbers the user picks, usually by
// pinning values in the Status drawer. Pure helpers for its size and list.
import type { Telemetry } from "./core";
import { field, fmtValue, isMav, level, type Level } from "./fields";
import type { GadgetCfg } from "./store";

/** Default size of one value. */
export const QUICK_TILE = { w: 124, h: 62 };
export const QUICK_MAX_COLS = 4;

/** Columns: the user's choice, else 1 for one value, 2 up to four, then 3. */
export function quickCols(n: number, cols?: number): number {
  const c = cols ?? (n <= 1 ? 1 : n <= 4 ? 2 : 3);
  return Math.max(1, Math.min(QUICK_MAX_COLS, c, Math.max(1, n)));
}

export const quickRows = (n: number, cols: number) => Math.max(1, Math.ceil(n / cols));

/** Size of one value in this gadget now (the user may have resized it). */
export function tileSize(g: Pick<GadgetCfg, "w" | "h" | "fields" | "cols">) {
  const n = g.fields?.length ?? 0;
  const c = quickCols(n, g.cols);
  return { w: g.w / c, h: g.h / quickRows(n, c) };
}

/** What a tile shows now, in the units chosen now: a field object from before a unit change would still give the old ones. */
export function tileValue(key: string, tel: Telemetry | null): { text: string; level: Level } {
  const f = field(key);
  const v = tel || isMav(key) ? f.get(tel!) : NaN;
  return { text: fmtValue(v, f.decimals, f.wrap), level: level(v, f.bad, f.warn, f.crit) };
}

/** Gadget size for `n` values at a tile size. */
export function quickSize(n: number, cols: number | undefined, tile: { w: number; h: number } = QUICK_TILE) {
  const c = quickCols(n, cols);
  return { w: Math.round(c * tile.w), h: Math.round(quickRows(n, c) * tile.h) };
}

/** The change that sets a new list of values, keeping each value's size. */
export function withFields(g: GadgetCfg, fields: string[], cols = g.cols): Partial<GadgetCfg> {
  const tile = (g.fields?.length ?? 0) > 0 ? tileSize(g) : QUICK_TILE;
  return { fields, cols, ...quickSize(fields.length, cols, tile) };
}

export const addField = (g: GadgetCfg, key: string) => (g.fields?.includes(key) ? {} : withFields(g, [...(g.fields ?? []), key]));
export const removeField = (g: GadgetCfg, key: string) => withFields(g, (g.fields ?? []).filter((k) => k !== key));
export const replaceField = (g: GadgetCfg, i: number, key: string) =>
  withFields(g, (g.fields ?? []).map((k, j) => (j === i ? key : k)).filter((k, j, a) => a.indexOf(k) === j));

/** Every value shown in a quick values gadget. */
export const pinnedKeys = (gadgets: GadgetCfg[]) => [...new Set(gadgets.filter((g) => g.kind === "quick").flatMap((g) => g.fields ?? []))];
