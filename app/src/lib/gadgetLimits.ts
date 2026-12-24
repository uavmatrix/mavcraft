/**
 * What a limit box (min, max, warn, crit) stores when it is left: the number
 * typed in it, undefined for one that was emptied, or null when it still says
 * what it said. The box shows the value's own limit until one is set, and just
 * passing through must not fix that one as the gadget's: it would no longer
 * follow the value or the units.
 */
export function typedLimit(el: { value: string; defaultValue: string }): number | undefined | null {
  if (el.value === el.defaultValue) return null;
  return el.value === "" ? undefined : Number(el.value);
}
