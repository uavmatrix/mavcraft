// Values typed on the Params page and not written yet. The page is unmounted
// when another view opens, so they are kept here and are back when the page
// is: only for the same drone on the same link, and never past a switch to
// another drone (`vehicleSwitches`).
import { vehicleSwitches } from "./store";

let draft: { of: string; edits: Record<string, string> } | null = null;

/** Which drone the edits are for. `shown` names it as the page does. */
const owner = (shown: string) => `${shown}@${vehicleSwitches.n}`;

export function keepParamDraft(shown: string, edits: Record<string, string>) {
  draft = Object.keys(edits).length ? { of: owner(shown), edits } : null;
}

/** The unwritten edits for this drone; those of another one are dropped. */
export function paramDraft(shown: string): Record<string, string> {
  if (draft && draft.of !== owner(shown)) draft = null;
  return draft?.edits ?? {};
}

/** A link opened, or the drone left: the next one may be another behind the same id. */
export const dropParamDraft = () => void (draft = null);
