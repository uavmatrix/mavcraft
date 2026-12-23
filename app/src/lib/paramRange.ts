// Asking before a value outside ArduPilot's recommended range is written.
import i18n from "../i18n";
import { ask } from "./safety";
import { useApp } from "./store";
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

/** Whether a typed value may be written: asks about an unusual one, and says why another is refused. */
export async function mayWrite(name: string, value: number, firmware: string | null | undefined, doc: ParamMeta | undefined, ptype: number | undefined): Promise<boolean> {
  const bad = checkWrite(firmware, doc, value, ptype);
  if (bad === "unusual") return okOutsideRange([{ name, value }], firmware, () => doc, () => ptype);
  if (bad) useApp.getState().toast("warn", bad === "integer" ? i18n.t("params.notInteger") : i18n.t("params.outOfRange", { min: doc?.min ?? "−∞", max: doc?.max ?? "∞" }));
  return !bad;
}
