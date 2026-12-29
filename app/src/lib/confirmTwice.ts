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
