import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

/**
 * A dropdown under `anchor`, drawn on the body in a portal so the scrolling
 * list it sits in can't clip it. It opens below the anchor, flips up when there
 * is no room, and stays inside the window: a menu taller than the window scrolls.
 * It closes on an outside press, Escape, or when anything else scrolls or the
 * window resizes (so it never drifts off its anchor).
 */
export function useAnchoredMenu(open: boolean, onClose: () => void, anchor: RefObject<HTMLElement | null>) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useLayoutEffect(() => {
    const m = menuRef.current;
    const a = anchor.current?.getBoundingClientRect();
    if (!open || !a || !m) return;
    // Under the interface-scale CSS zoom, rects are in screen pixels but top/left are
    // in unzoomed units: convert the anchor and the window into the menu's units.
    const z = Number(document.documentElement.style.zoom) || 1;
    const vw = window.innerWidth / z;
    const vh = window.innerHeight / z;
    const maxHeight = vh - 16;
    const height = Math.min(m.offsetHeight, maxHeight);
    const below = a.bottom / z + 4;
    const top = below + height <= vh - 8 ? below : Math.min(Math.max(8, a.top / z - 4 - height), vh - 8 - height);
    const left = Math.max(8, Math.min(a.right / z - m.offsetWidth, vw - m.offsetWidth - 8));
    setStyle({ top, left, maxHeight, overflowY: "auto" });
    // Keyboard users land on the first item, without scrolling the list under it.
    m.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [open, anchor]);
  useEffect(() => {
    if (!open) return;
    const close = () => closeRef.current();
    const down = (e: PointerEvent) => {
      const el = e.target as Node;
      if (anchor.current?.contains(el) || menuRef.current?.contains(el)) return;
      close();
    };
    const scroll = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node)) close();
    };
    // Capture, so Escape closes only the menu: it never reaches the drawer's Escape handler.
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
      anchor.current?.focus();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open, anchor]);
  return { menuRef, style };
}
