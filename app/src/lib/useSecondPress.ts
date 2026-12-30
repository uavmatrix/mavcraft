import { useState } from "react";
import { secondPresses } from "./confirmTwice";

/**
 * For a button that deletes or replaces something on its second press (lib/confirmTwice.ts).
 * `press(key)` is true when this press confirms; `asking` is the key the button now asks about.
 */
export function useSecondPress() {
  const [asking, setAsking] = useState<string | null>(null);
  const [presses] = useState(() => secondPresses(setAsking));
  return { asking, ...presses };
}
