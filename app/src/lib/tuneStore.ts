// Edits on the tuning pages wait here until the operator reviews and writes
// them, all at once. The last write can be taken back the same way.
import { create } from "zustand";
import { core } from "./core";
import { shownSysid } from "./fleet";
import { errorText } from "./actions";
import { onDropDraft } from "./paramDraft";
import { guard } from "./safety";
import { useApp } from "./store";
import i18n from "../i18n";
import {
  blocked,
  defFor,
  ownRatios,
  planWrites,
  sameValue,
  valueOf,
  type Change,
} from "./tuning";

interface TuneState {
  /** Edited values by parameter name, in that name's stored unit. */
  pending: Record<string, number>;
  /** Edits that also write their linked values (made on the basic page). */
  linked: Record<string, true>;
  /** The changes on review, while the dialog is open. */
  review: Change[] | null;
  /** The review takes the last write back; the edits that wait aren't part of it. */
  undoing: boolean;
  writing: boolean;
  /** What the last write replaced, to take it back. */
  last: Record<string, number>;
}

export const useTune = create<TuneState>(() => ({
  pending: {},
  linked: {},
  review: null,
  undoing: false,
  writing: false,
  last: {},
}));

const params = () => useApp.getState().params;
const fw = () => useApp.getState().t?.firmware;

/**
 * Edit a value; going back to the vehicle's value drops the edit. `withLinks`
 * also writes the values the row says it sets (basic page).
 */
export function edit(name: string, to: number, withLinks = false) {
  // A whole-number parameter (ptype 9 and 10 are the real ones) can't store a
  // typed 100.5: the box shows the number it will hold.
  const ptype = params()[name]?.ptype;
  const value = ptype === undefined || ptype === 9 || ptype === 10 ? to : Math.round(to);
  const cur = valueOf(params(), name, fw());
  const { pending: p, linked: l } = useTune.getState();
  const pending = { ...p };
  const linked = { ...l };
  if (cur !== undefined && sameValue(cur, value) && (!withLinks || ownRatios(params()))) {
    delete pending[name];
    delete linked[name];
  } else {
    pending[name] = value;
    if (withLinks) linked[name] = true;
    else delete linked[name];
  }
  useTune.setState({ pending, linked });
}

export function discard(name?: string) {
  if (!name) return useTune.setState({ pending: {}, linked: {} });
  const pending = { ...useTune.getState().pending };
  const linked = { ...useTune.getState().linked };
  delete pending[name];
  delete linked[name];
  useTune.setState({ pending, linked });
}

/** The changes the pending edits make, linked values included. */
export function changes(): Change[] {
  const { pending, linked } = useTune.getState();
  return planWrites(pending, (n) => defFor(n, !!linked[n]), params(), fw());
}

export function openReview() {
  const c = changes();
  if (c.length) useTune.setState({ review: c, undoing: false });
}

export const closeReview = () => useTune.setState({ review: null });

/**
 * Put the values from before the last write up for review. Edits that wait
 * stay as they are. The vehicle had these values, so one outside the hard
 * limits is pointed out, not refused.
 */
export function reviewUndo() {
  const back = planWrites(useTune.getState().last, (n) => defFor(n, false), params(), fw()).map((c) => ({
    ...c,
    flags: c.flags.map((f) => (f === "hard" ? "safe" : f)),
  }));
  useTune.setState(back.length ? { review: back, undoing: true } : { last: {} });
}

/** Write the changes on review, one by one. Stops at nothing: each failure is reported. */
export async function writeReviewed() {
  const { review: list, undoing, last } = useTune.getState();
  if (!list?.length || blocked(list) || useTune.getState().writing) return;
  useTune.setState({ writing: true });
  // All of it goes to the drone it was reviewed on: another drone active meanwhile refuses the rest.
  const target = shownSysid();
  const started = resets;
  const before: Record<string, number> = {};
  const failed: string[] = [];
  // The review dialog already showed the armed warning; don't ask twice.
  await guard(
    { kind: "params", count: list.length },
    async () => {
      for (const c of list) {
        try {
          await core.setParam(c.name, c.to, target);
          before[c.name] = c.from;
        } catch (e) {
          failed.push(`${c.name}: ${errorText(e)}`);
        }
      }
    },
    true,
  );
  const pending = { ...useTune.getState().pending };
  const linked = { ...useTune.getState().linked };
  for (const c of list) {
    if (undoing || !(c.name in before)) continue;
    delete pending[c.name];
    delete linked[c.name];
  }
  // Linked edits whose own value didn't change still came from an edit.
  for (const n of Object.keys(pending))
    if (list.some((c) => c.linkedTo === n && c.name in before))
      delete pending[n];
  // What didn't go back can be tried again; when all did, Undo brings the write back.
  const missed = undoing ? Object.fromEntries(Object.entries(last).filter(([n]) => list.some((c) => c.name === n) && !(n in before))) : {};
  // The edits were dropped meanwhile (another drone): what is here now is the
  // new drone's. Its edits stay, and it gets no Undo with the first one's values.
  if (resets === started) {
    if (shownSysid() !== target) resetTune();
    else
      useTune.setState({
        writing: false,
        review: null,
        pending,
        linked,
        last: Object.keys(missed).length ? missed : Object.keys(before).length ? before : useTune.getState().last,
      });
  }
  const app = useApp.getState();
  if (failed.length)
    app.toast(
      "error",
      i18n.t("tuning.review.failed", { list: failed.join(", ") }),
    );
  else app.toast("ok", i18n.t("tuning.review.written", { count: list.length }));
}

/** Counts resetTune() calls, so a write that ends after one leaves the newer edits alone. */
let resets = 0;

/** Forget everything (another vehicle became active). */
export function resetTune() {
  resets++;
  useTune.setState({
    pending: {},
    linked: {},
    review: null,
    undoing: false,
    writing: false,
    last: {},
  });
}
// Also while no tuning page is open: the next drone may have the same id, and
// it would be offered this one's gains, to write and by Undo.
onDropDraft(resetTune);
