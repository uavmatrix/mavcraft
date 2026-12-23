// The value typed for a parameter on the Params page.
import { parseNumberText } from "./numberText";

/**
 * The number in `text`, with a decimal point or comma, or NaN when it is none.
 * A whole-number parameter takes no comma: "3,000" could be meant as three
 * thousand or as three, so it is not guessed.
 */
export function typedParam(text: string, ptype: number | undefined): number {
  const whole = ptype !== undefined && ptype !== 9 && ptype !== 10;
  if (whole && text.includes(",")) return NaN;
  return parseNumberText(text) ?? NaN;
}
