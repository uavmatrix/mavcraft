// A button that asks for a second press before it acts (ConfirmButton: Force
// disarm, Takeoff, Start mission, Reboot). The second press confirms only when
// the person could have read what they are confirming. A double click, a double
// tap and a worn mouse button that bounces all press twice within a moment:
// that is one press, and it must not stop the motors in the air.

/**
 * A second press sooner than this is part of the first, ms. Longer than the
 * double-click time of Windows (500 ms) and macOS, shorter than reading the
 * new label and pressing again on purpose.
 */
export const CONFIRM_MIN_MS = 600;

/** The button goes back to its own label after this long without a second press, ms. */
export const CONFIRM_WINDOW_MS = 3000;

/**
 * What a press does. `askedAt` is when the button started asking for the
 * second press (null: it shows its own label), `now` is the time of this press.
 */
export function confirmPress(askedAt: number | null, now: number): "ask" | "ignore" | "confirm" {
  if (askedAt === null) return "ask";
  const since = now - askedAt;
  // A clock that went backwards: treat it as too soon.
  if (since < CONFIRM_MIN_MS) return "ignore";
  return since <= CONFIRM_WINDOW_MS ? "confirm" : "ask";
}

/** What a control asks a second press for, and since when. One control can ask for several things (a row of a list each). */
export interface Asked {
  key: string;
  at: number;
}

/**
 * A press on `key` in a control that keeps asking until it loses the focus:
 * delete a file, replace the open plan. Asks first, and takes only a press that
 * isn't part of the first one as the answer.
 */
export function secondPress(asked: Asked | null, key: string, now: number): { asked: Asked | null; confirmed: boolean } {
  if (asked?.key !== key) return { asked: { key, at: now }, confirmed: false };
  // A clock that went backwards counts as too soon here as well.
  if (now - asked.at < CONFIRM_MIN_MS) return { asked, confirmed: false };
  return { asked: null, confirmed: true };
}
