/**
 * True while an element that matches `selector` is on screen in this window. Use it to ask
 * whether a dialog or menu is open: the 3D terrain keeps its own hidden "Data attribution"
 * dialog in the page, so finding one in the page says nothing.
 */
export function onScreen(selector: string): boolean {
  return [...document.querySelectorAll(selector)].some((el) => el.getClientRects().length > 0);
}
