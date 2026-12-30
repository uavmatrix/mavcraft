// A gadget's own limits (scale ends, warning and critical, a gauge's colour
// bands) are kept in the units they were typed in: the display units. When the
// user switches units the numbers follow, so a warning at 120 m becomes one at
// 393.7 ft and not one at 120 ft. The main window converts them, however the
// units were changed (a preset, one unit, a reset and its undo, another window).
import { baseField } from "./fields";
import { useApp, type GadgetCfg } from "./store";
import { UNIT_CHOICES, fromDisplay, prefs, toDisplay, unitsSig, useUnits, type UnitPrefs } from "./units";

/**
 * The number with the fewest decimals within `tol` of `v`: 120 m reads 393.7 ft,
 * and going back to metres gives 120 again, not 119.99976.
 */
export function tidy(v: number, tol = 2e-4 * Math.abs(v)): number {
  for (let d = 0; d < 9; d++) {
    const c = +v.toFixed(d);
    if (Math.abs(c - v) <= tol) return c;
  }
  return v;
}

/** The gadget with its limits in the units of `to` instead of `from`; the same object when none of them change. */
export function limitsIn(g: GadgetCfg, from: UnitPrefs, to: UnitPrefs): GadgetCfg {
  const dim = g.field ? baseField(g.field)?.dim : undefined;
  if (!dim || from[dim] === to[dim]) return g;
  const raw = (v: number) => toDisplay(dim, fromDisplay(dim, v, from), to);
  // Degrees have another zero: 0 °F must come back as 0, not as -0.004.
  const zero = Math.abs(raw(0));
  const conv = (v: number) => tidy(raw(v), 2e-4 * (Math.abs(raw(v)) + zero));
  const out = { ...g };
  let changed = false;
  for (const k of ["min", "max", "warn", "crit"] as const) {
    const v = g[k];
    if (typeof v !== "number") continue;
    out[k] = conv(v);
    changed = true;
  }
  if (g.inst && Array.isArray(g.inst.bands) && g.inst.bands.length) {
    out.inst = { ...g.inst, bands: g.inst.bands.map((b) => (typeof b?.from === "number" && typeof b.to === "number" ? { ...b, from: conv(b.from), to: conv(b.to) } : b)) };
    changed = true;
  }
  return changed ? out : g;
}

/** Main window: when the units change, the open gadgets' and the saved cockpits' limits change with them. */
export function startGadgetUnits(): () => void {
  let from = prefs();
  return useUnits.subscribe(() => {
    const to = prefs();
    if (unitsSig(from) === unitsSig(to)) return;
    const was = from;
    const conv = (g: GadgetCfg) => limitsIn(g, was, to);
    from = to;
    const { settings: s, setSettings } = useApp.getState();
    setSettings({ gadgets: s.gadgets.map(conv), cockpits: s.cockpits.map((c) => ({ ...c, gadgets: c.gadgets.map(conv) })) });
  });
}

/** The units a cockpit file says its limits are in, or null for an older file without them. */
export function fileUnits(v: unknown): UnitPrefs | null {
  if (!v || typeof v !== "object") return null;
  const u = v as Record<string, unknown>;
  const keys = Object.keys(UNIT_CHOICES) as (keyof UnitPrefs)[];
  return keys.every((k) => (UNIT_CHOICES[k] as readonly unknown[]).includes(u[k])) ? (Object.fromEntries(keys.map((k) => [k, u[k]])) as unknown as UnitPrefs) : null;
}
