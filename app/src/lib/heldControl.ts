// A finger that rests on a stick, the gimbal pad or a zoom button is using it.
// To the phone that is a long press, and a long press asks for the menu a
// right-click opens: it covered the screen in the middle of the movement.
// Controls that work while they are held carry `data-held`.

/** Whether this request for a menu comes from a finger using a held control. A mouse's right-click never does. */
export const fromHeldControl = (e: { pointerType?: string; target: EventTarget | null }) =>
  e.pointerType === "touch" && !!(e.target as Element | null)?.closest?.("[data-held]");

/** Keeps the menus away, before anything on `doc` sees the event. Returns how to stop. */
export function keepMenusOffHeldControls(doc: Document): () => void {
  const onMenu = (e: MouseEvent) => {
    if (!fromHeldControl(e as PointerEvent)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  doc.addEventListener("contextmenu", onMenu, true);
  return () => doc.removeEventListener("contextmenu", onMenu, true);
}
