import { useEffect, useRef } from "react";

/** Calls `lost` when the window loses focus or is hidden: a press can't outlive the operator switching away. */
export function useLostFocus(lost: () => void) {
  const ref = useRef(lost);
  ref.current = lost;
  useEffect(() => {
    const blur = () => ref.current();
    const hidden = () => document.hidden && ref.current();
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, []);
}

/**
 * What ends a press that is under way: set `current` to it while pressed, null
 * after. It is called when the control goes away (another view, the gadget
 * closed, the vehicle's link gone), which gets no pointer-up, and when the
 * window loses focus.
 */
export function useLetGo() {
  const end = useRef<(() => void) | null>(null);
  useEffect(() => () => end.current?.(), []);
  useLostFocus(() => end.current?.());
  return end;
}
