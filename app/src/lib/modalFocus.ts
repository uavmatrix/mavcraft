// Keeps the keyboard in an open dialog: Tab and Shift+Tab go round its own controls and never
// reach the page behind it, where Enter would press a button the dialog covers.
import { useEffect } from "react";

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

const shown = (el: Element) => el.getClientRects().length > 0;

/** The dialog on top in this window, or null. Hidden ones, such as the 3D terrain's "Data attribution", don't count. */
export function topDialog(doc: Document = document): HTMLElement | null {
  const open = [...doc.querySelectorAll<HTMLElement>('[aria-modal="true"]')].filter(shown);
  const onTop = open.filter((d) => {
    const r = d.getBoundingClientRect();
    return d.contains(doc.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  });
  return onTop.pop() ?? open.pop() ?? null;
}

/** Where Tab goes when it would leave the dialog; null lets the browser move to the next control. */
export function tabTarget(dialog: HTMLElement, active: Element | null, back: boolean): HTMLElement | null {
  const items = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.hasAttribute("disabled") && shown(el));
  if (!items.length) return null;
  const [first, last] = [items[0], items[items.length - 1]];
  if (!active || !dialog.contains(active)) return back ? last : first;
  if (back) return active === first ? last : null;
  return active === last ? first : null;
}

/** Tab stays in the open dialog. Mounted once per window (SharedOverlays). */
export function useModalFocus() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;
      const dialog = topDialog();
      const to = dialog && tabTarget(dialog, document.activeElement, e.shiftKey);
      if (!to) return;
      e.preventDefault();
      to.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
