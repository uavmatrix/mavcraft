/**
 * Runs `close` when Escape is pressed, for an open menu; returns how to stop listening. The key
 * is the menu's alone: a drawer under it stays open, and a full screen window stays full screen.
 */
export function onEscape(close: () => void): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    close();
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
