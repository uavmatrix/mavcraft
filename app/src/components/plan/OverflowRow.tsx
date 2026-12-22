import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MoreHorizontal } from "lucide-react";
import { PlanPopDown, popStyle } from "../../lib/planPop";

export interface OverflowItem {
  id: string;
  /** What shows in the row while it fits. */
  node: ReactNode;
  /** What the More menu shows for it once it no longer fits (usually a MenuRow). */
  menu: ReactNode;
  /** A divider before it in the row. */
  sep?: boolean;
}

const GAP = 4; // gap-1
const MORE_W = 26;
const GUESS_W = 28; // an item not measured yet (it appeared while hidden)

/**
 * A row of tools that fills the space it gets: the ones that don't fit, from the end, move
 * into a "⋯" menu, so nothing is pushed off the toolbar or hides what comes after it.
 */
export function OverflowRow({ items, className = "" }: { items: OverflowItem[]; className?: string }) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const widths = useRef(new Map<string, number>());
  const [shown, setShown] = useState(items.length);
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const fit = useRef(() => {});
  fit.current = () => {
    const el = box.current;
    if (!el) return;
    el.querySelectorAll<HTMLElement>("[data-ovf]").forEach((c) => widths.current.set(c.dataset.ovf!, c.offsetWidth));
    const list = itemsRef.current;
    const w = (i: number) => (widths.current.get(list[i].id) ?? GUESS_W) + GAP;
    const avail = el.clientWidth;
    let total = 0;
    for (let i = 0; i < list.length; i++) total += w(i);
    let n = list.length;
    if (total > avail) {
      n = 0;
      let used = MORE_W;
      while (n < list.length && used + w(n) <= avail) used += w(n++);
    }
    setShown(n);
  };
  // Measure after every render: labels and counts in the row change their width.
  useLayoutEffect(() => fit.current());
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => fit.current());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !menuRef.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);

  const n = Math.min(shown, items.length);
  const hidden = items.slice(n);
  useEffect(() => {
    if (!hidden.length && open) setOpen(false);
  }, [hidden.length, open]);

  return (
    <div ref={box} className={`flex items-center gap-1 flex-1 min-w-[28px] overflow-hidden ${className}`} data-testid="plan-tools">
      {items.slice(0, n).map((it) => (
        <div key={it.id} data-ovf={it.id} className="flex items-center gap-1 shrink-0">
          {it.sep && <span className="w-px h-4 bg-line mx-1" />}
          {it.node}
        </div>
      ))}
      {hidden.length > 0 && (
        <div ref={menuRef} className="shrink-0">
          <button className={`btn btn-ghost h-6 w-6 p-0 ${open ? "text-primary" : ""}`} onClick={() => setOpen(!open)} title={t("plan.more")} aria-expanded={open} data-testid="plan-more">
            <MoreHorizontal size={14} />
          </button>
          {open && <OverflowMenu anchor={menuRef.current} items={hidden} onClose={() => setOpen(false)} />}
        </div>
      )}
    </div>
  );
}

/** The More menu sits outside the row's clipping, above (or under) the ⋯ button. */
function OverflowMenu({ anchor, items, onClose }: { anchor: HTMLElement | null; items: OverflowItem[]; onClose: () => void }) {
  const down = useContext(PlanPopDown);
  const r = anchor?.getBoundingClientRect();
  if (!r) return null;
  return (
    <div
      className="fixed z-50 min-w-[200px] overflow-y-auto rounded-md border border-line bg-panel shadow-xl py-1 text-xs"
      // Never taller than the room it has, however high the mission dock is dragged.
      style={{ left: Math.max(4, Math.min(r.left, window.innerWidth - 224)), ...popStyle(down, r) }}
      onClick={(e) => (e.target as HTMLElement).closest("[data-menu-close]") && onClose()}
    >
      {items.map((it, i) => (
        <div key={it.id}>
          {it.sep && i > 0 && <div className="h-px bg-line my-1" />}
          {it.menu}
        </div>
      ))}
    </div>
  );
}

/** One line in a toolbar menu: icon, label, and an optional hint under it. Clicking it closes the menu. */
export function MenuRow({ icon, label, hint, onClick, disabled, active, title, testid }: { icon?: ReactNode; label: ReactNode; hint?: ReactNode; onClick: () => void; disabled?: boolean; active?: boolean; title?: string; testid?: string }) {
  return (
    <button
      data-menu-close
      disabled={disabled}
      title={title}
      data-testid={testid}
      className={`w-full flex items-start gap-2 px-2.5 py-1.5 text-start hover:bg-raised disabled:opacity-40 disabled:hover:bg-transparent ${active ? "text-primary" : ""}`}
      onClick={onClick}
    >
      <span className={`mt-px w-[14px] shrink-0 flex justify-center ${active ? "" : "text-primary"}`}>{icon}</span>
      <span className="min-w-0">
        <span className="block font-medium">{label}</span>
        {hint && <span className="block text-dim whitespace-normal">{hint}</span>}
      </span>
    </button>
  );
}
