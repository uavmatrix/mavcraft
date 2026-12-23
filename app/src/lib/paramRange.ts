// Asking before a value outside ArduPilot's recommended range is written.
import { ask } from "./safety";
import { checkWrite, type ParamMeta } from "./px4";

export interface RangeWrite {
  name: string;
  value: number;
}

const MOST = 6;

/** The values outside the range ArduPilot recommends, as "NAME = 0 (5 – 50)". */
export function unusualList(
  list: RangeWrite[],
  firmware: string | null | undefined,
  docOf: (name: string) => ParamMeta | undefined,
  ptypeOf: (name: string) => number | undefined,
): string[] {
  return list
    .filter((w) => checkWrite(firmware, docOf(w.name), w.value, ptypeOf(w.name)) === "unusual")
    .map((w) => {
      const m = docOf(w.name);
      return `${w.name} = ${w.value} (${m?.min ?? "−∞"} – ${m?.max ?? "∞"})`;
    });
}

/** Asks about the values outside the recommended range, once for all of them. False: write nothing. */
export async function okOutsideRange(...args: Parameters<typeof unusualList>): Promise<boolean> {
  const odd = unusualList(...args);
  if (!odd.length) return true;
  const list = odd.slice(0, MOST).join(", ") + (odd.length > MOST ? ` … (+${odd.length - MOST})` : "");
  return ask({ key: "paramRange", vars: { list }, danger: false });
}
