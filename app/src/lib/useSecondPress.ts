import { useCallback, useRef, useState } from "react";
import { secondPress, type Asked } from "./confirmTwice";

/**
 * For a button that deletes or replaces something on its second press (lib/confirmTwice.ts).
 * `press(key)` is true when this press confirms; `asking` is the key the button now asks about.
 */
export function useSecondPress() {
  const [asked, setAsked] = useState<Asked | null>(null);
  // Read at the press itself: the second click of a double click can come before the first one is drawn.
  const latest = useRef(asked);
  const put = useCallback((a: Asked | null) => {
    latest.current = a;
    setAsked(a);
  }, []);
  const press = useCallback(
    (key = "") => {
      const r = secondPress(latest.current, key, performance.now());
      put(r.asked);
      return r.confirmed;
    },
    [put],
  );
  /** Ask without a press: the action itself found out that it would replace something. */
  const ask = useCallback((key = "") => put({ key, at: performance.now() }), [put]);
  const drop = useCallback(() => put(null), [put]);
  return { asking: asked?.key ?? null, press, ask, drop };
}
