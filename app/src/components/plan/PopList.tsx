import { useContext, useEffect, useState, type ReactNode } from "react";
import { PlanPopDown, popLeft, popStyle } from "../../lib/planPop";

/**
 * A list a Plan toolbar button opens, placed on the screen itself so that the
 * toolbar can't cut it and all of it is in view, also on a phone. Goes away
 * when the pointer leaves it, on Escape, and on a tap or click anywhere else.
 */
export function PopList({ anchor, width, onClose, children }: { anchor: HTMLElement | null; width: number; onClose: () => void; children: ReactNode }) {
  const down = useContext(PlanPopDown);
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const away = (e: PointerEvent) => !anchor?.contains(e.target as Node) && !box?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // On the way down: the map keeps some of its touches to itself.
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", esc);
    };
  });
  if (!anchor) return null;
  const r = anchor.getBoundingClientRect();
  const { maxHeight, ...at } = popStyle(down, r);
  return (
    <div
      ref={setBox}
      className="fixed z-800 overflow-y-auto overflow-x-hidden whitespace-normal panel bg-panel shadow-xl py-1 text-xs"
      style={{ left: popLeft(r, width), width: `min(${width}px, 100vw - 8px)`, maxHeight: Math.min(360, maxHeight), ...at }}
      onMouseLeave={onClose}
    >
      {children}
    </div>
  );
}
