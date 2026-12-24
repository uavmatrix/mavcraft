// iPhone and iPad: a long press opens what a right-click opens on a computer.
// Android's web view turns a long press into a `contextmenu` event by itself;
// iOS never does, so every such menu (Fly here on the map, a waypoint's, the
// video's, silencing a message) was out of reach there.
import { isIOS } from "./platform";

/** As long as Android waits. */
const HOLD_MS = 500;
/** A finger that moves further than this (page pixels) drags. */
const SLOP = 10;

/** Whether a finger that went from `a` to `b` is still holding, not dragging. */
export const still = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(b.x - a.x, b.y - a.y) <= SLOP;

/** Turns a long press on `win`'s page into a `contextmenu` event. Returns how to stop it. */
export function watchLongPress(win: Window): () => void {
  const doc = win.document;
  let timer = 0;
  let from: { x: number; y: number } | null = null;
  /** A menu opened under this finger: lifting it isn't a tap on that menu. */
  let opened = false;
  const stop = () => {
    win.clearTimeout(timer);
    from = null;
  };
  const start = (e: TouchEvent) => {
    stop();
    // One more finger after the menu opened belongs to the same press: that press still isn't a tap.
    if (e.touches.length === 1) opened = false;
    const target = e.target as Element | null;
    // A second finger pinches; in a text field iOS selects text.
    if (e.touches.length !== 1 || !target?.dispatchEvent || target.closest?.("input, textarea, select, [contenteditable]")) return;
    const { clientX: x, clientY: y, screenX, screenY } = e.touches[0];
    from = { x, y };
    timer = win.setTimeout(() => {
      from = null;
      const press = new PointerEvent("contextmenu", { pointerType: "touch", bubbles: true, cancelable: true, composed: true, view: win, button: 2, clientX: x, clientY: y, screenX, screenY });
      // Only a menu of the thing pressed counts. The page itself takes every such event on a map, to keep
      // the browser's own menu away (WindowShell.tsx, on the document): look before it gets there.
      let seen = false;
      const check = () => ((seen = true), (opened = press.defaultPrevented));
      doc.body.addEventListener("contextmenu", check);
      target.dispatchEvent(press);
      doc.body.removeEventListener("contextmenu", check);
      if (!seen) opened = press.defaultPrevented;
    }, HOLD_MS);
  };
  const move = (e: TouchEvent) => {
    if (from && !still(from, { x: e.touches[0].clientX, y: e.touches[0].clientY })) stop();
  };
  const end = (e: TouchEvent) => {
    stop();
    // No tap after it: that would press, or close, the menu under the finger.
    if (opened && e.cancelable) e.preventDefault();
    if (!e.touches.length) opened = false;
  };
  doc.addEventListener("touchstart", start, { capture: true, passive: true });
  doc.addEventListener("touchmove", move, { capture: true, passive: true });
  doc.addEventListener("touchend", end, { capture: true, passive: false });
  doc.addEventListener("touchcancel", stop, { capture: true });
  return () => {
    stop();
    doc.removeEventListener("touchstart", start, { capture: true });
    doc.removeEventListener("touchmove", move, { capture: true });
    doc.removeEventListener("touchend", end, { capture: true });
    doc.removeEventListener("touchcancel", stop, { capture: true });
  };
}

export function startLongPress() {
  if (isIOS) watchLongPress(window);
}
