/** What is open now, the newest last. */
const open: object[] = [];

/**
 * Runs `close` when Escape is pressed, for an open menu; returns how to stop listening. The key
 * is the menu's alone: a drawer under it stays open, and a full screen window stays full screen.
 * With one menu opened from another, Escape closes the newest only.
 */
export function onEscape(close: () => void): () => void {
  const me = {};
  open.push(me);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || open[open.length - 1] !== me) return;
    e.preventDefault();
    close();
  };
  window.addEventListener("keydown", onKey, true);
  return () => {
    const at = open.indexOf(me);
    if (at >= 0) open.splice(at, 1);
    window.removeEventListener("keydown", onKey, true);
  };
}
