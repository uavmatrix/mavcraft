/**
 * Leave the field being typed in, when it is inside `panel`: number boxes save
 * when they lose focus, and a panel that closes under them takes them away
 * before that. Call it right before closing the panel from outside.
 */
export function leaveField(panel: HTMLElement | null) {
  const f = document.activeElement as HTMLElement | null;
  if (f && panel?.contains(f)) f.blur();
}
