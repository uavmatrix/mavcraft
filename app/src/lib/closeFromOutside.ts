/**
 * Close a panel by a press outside it. The field being typed in inside it is
 * left first: number boxes save when they lose focus, and a panel that closes
 * under them takes them away before that.
 */
export function closeFromOutside(panel: HTMLElement | null, close: () => void) {
  const f = document.activeElement as HTMLElement | null;
  if (f && panel?.contains(f)) f.blur();
  close();
}
