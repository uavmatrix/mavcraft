// Values typed on the Params page and not written yet. The page is unmounted
// when another view opens, so they are kept here and are there again when it
// is back: only for the same drone, and never past a switch to another one
// (`vehicleSwitches`).
import { useCallback, useEffect } from "react";
import { create } from "zustand";
import { vehicleSwitches } from "./store";

export type ParamDraft = Record<string, string>;
const NONE: ParamDraft = {};

/** The edits, and the drone they are for. */
export const useParamDraft = create<{ of: string; edits: ParamDraft }>(() => ({ of: "", edits: NONE }));

const owner = (shown: string) => `${shown}@${vehicleSwitches.n}`;

/** Edits for `shown` from now on; those of another drone are dropped. */
export function claimParamDraft(shown: string) {
  const of = owner(shown);
  if (useParamDraft.getState().of !== of) useParamDraft.setState({ of, edits: NONE });
}

/**
 * The unwritten edits for the drone `shown`, and a setter like useState's. The
 * setter still works after the page is gone, as a write can end then, but does
 * nothing once the edits are another drone's.
 */
export function useParamEdits(shown: string): [ParamDraft, (next: ParamDraft | ((now: ParamDraft) => ParamDraft)) => void] {
  const of = owner(shown);
  const edits = useParamDraft((s) => (s.of === of ? s.edits : NONE));
  useEffect(() => claimParamDraft(shown), [shown, of]);
  const set = useCallback(
    (next: ParamDraft | ((now: ParamDraft) => ParamDraft)) => {
      const now = useParamDraft.getState();
      if (now.of === of) useParamDraft.setState({ edits: typeof next === "function" ? next(now.edits) : next });
    },
    [of],
  );
  return [edits, set];
}

/** `now` without the edits that a write of `sent` is done with: not what it left in `kept`, nor what was typed since. */
export const withoutWritten = (now: ParamDraft, sent: ParamDraft, kept: ParamDraft): ParamDraft => Object.fromEntries(Object.entries(now).filter(([k, v]) => k in kept || v !== sent[k]));

const drops = new Set<() => void>();
/** Other edits that wait for one drone (lib/tuneStore.ts) go when these do. */
export const onDropDraft = (drop: () => void) => void drops.add(drop);

/** The link's cable was pulled: only the Params page's edits go. What was tuned waits for the drone that answers, as it is mostly the same one. */
export const dropTypedParams = () => useParamDraft.setState({ edits: NONE });

/** A link opened, the drone was removed, restarted by itself or became one of another kind: this may be another drone behind the same id. */
export function dropParamDraft() {
  dropTypedParams();
  for (const drop of drops) drop();
}
