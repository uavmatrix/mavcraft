// Right-click menu on a gadget: edit, change value, appearance or style, duplicate, pop
// out, reset range, lock and remove. Keyboard: the context-menu key or
// Shift+F10 on a focused gadget opens it, arrows move, Enter picks, Esc closes.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ArrowDownToLine, Boxes, Copy, SquareArrowOutUpRight, ListTree, Map as MapIcon, Lock, LockOpen, Palette, RotateCcw, Settings2, Trash2, type LucideIcon } from "lucide-react";
import type { GadgetCfg, GadgetKind } from "../lib/store";
import type { Destination } from "../lib/gadgetBoard";

/** A place a gadget (or group) can be moved to, and the move. */
export interface MoveTo {
  to: Destination;
  run: () => void;
}

export const MOVE_ICON: Record<Destination, LucideIcon> = { fly: ArrowDownToLine, map: MapIcon, board: SquareArrowOutUpRight };
export const MOVE_KEY: Record<Destination, string> = { fly: "gadgetMove.toFly", map: "gadgetMove.toMap", board: "gadgetMove.toBoard" };

/** Menu rows: one per place it can be moved to. */
export function MoveItems({ moves, run }: { moves?: MoveTo[]; run: (f: () => void) => () => void }) {
  const { t } = useTranslation();
  return (
    <>
      {(moves ?? []).map((m) => (
        <Item key={m.to} icon={MOVE_ICON[m.to]} onClick={run(m.run)}>
          <span data-move-to={m.to}>{t(MOVE_KEY[m.to])}</span>
        </Item>
      ))}
    </>
  );
}

export const GADGET_KINDS: GadgetKind[] = ["dial", "readout", "bar", "spark"];

export interface GadgetActions {
  edit: () => void;
  /** Background, text, colour and scale look. */
  appearance: () => void;
  changeValue: () => void;
  setKind: (k: GadgetKind) => void;
  duplicate: () => void;
  /** Other places it can go (Fly view, map window, gadget board); never the one it is on. */
  moves?: MoveTo[];
  resetRange: () => void;
  toggleLock: () => void;
  remove: () => void;
  /** Put it in a group, move it to another or take it out. */
  group?: () => void;
  /** Round instruments: back to their kind's default options. */
  resetInst?: () => void;
}

/** Whether the gadget has a range or thresholds the user changed. */
export const hasCustomRange = (g: GadgetCfg) => [g.min, g.max, g.warn, g.crit].some((x) => x !== undefined);

export function GadgetMenu({
  g,
  at,
  actions,
  onClose,
  returnFocus,
}: {
  g: GadgetCfg;
  at: { x: number; y: number };
  actions: GadgetActions;
  onClose: () => void;
  /** Called when the keyboard closes the menu, to put focus back on the gadget. */
  returnFocus: () => void;
}) {
  const { t } = useTranslation();
  const run = (f: () => void) => () => {
    onClose();
    f();
  };
  return (
    <MenuBox at={at} label={t("gadget.menu")} onClose={onClose} returnFocus={returnFocus}>
      <Item icon={Settings2} onClick={run(actions.edit)}>
        {t("gadget.edit")}
      </Item>
      <Item icon={ListTree} onClick={run(actions.changeValue)}>
        {t("gadget.changeValue")}
      </Item>
      <Item icon={Palette} onClick={run(actions.appearance)}>
        {t("gadgetLook.open")}
      </Item>
      <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadget.style")}</div>
      <div className="px-2 pb-1">
        <div className="seg w-full" role="group" aria-label={t("gadget.style")}>
          {GADGET_KINDS.map((k) => (
            <button
              key={k}
              role="menuitemradio"
              aria-checked={g.kind === k}
              className="flex-1"
              data-on={g.kind === k}
              tabIndex={-1}
              onClick={() => g.kind !== k && actions.setKind(k)}
            >
              {t(`gadget.kind.${k}`)}
            </button>
          ))}
        </div>
      </div>
      <Sep />
      <Item icon={Copy} onClick={run(actions.duplicate)}>
        {t("gadget.duplicate")}
      </Item>
      {actions.group && (
        <Item icon={Boxes} onClick={run(actions.group)}>
          {t("gadgetGroup.groupButton")}
        </Item>
      )}
      <MoveItems moves={actions.moves} run={run} />
      <Item icon={RotateCcw} disabled={!hasCustomRange(g)} onClick={run(actions.resetRange)}>
        {t("gadget.resetRange")}
      </Item>
      <Item icon={g.locked ? LockOpen : Lock} onClick={run(actions.toggleLock)}>
        {g.locked ? t("gadget.unlock") : t("gadget.lock")}
      </Item>
      <Sep />
      <Item icon={Trash2} danger onClick={run(actions.remove)}>
        {t("gadget.remove")}
        <span className="kbd ms-auto">Del</span>
      </Item>
    </MenuBox>
  );
}

/** A right-click menu: kept on screen, closed by an outside click, driven by the keyboard. */
export function MenuBox({
  at,
  label,
  onClose,
  returnFocus,
  children,
}: {
  at: { x: number; y: number };
  label: string;
  onClose: () => void;
  returnFocus: () => void;
  children: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  // Keep it on screen, then focus the first item for the keyboard.
  useLayoutEffect(() => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    setPos({ x: Math.max(6, Math.min(at.x, window.innerWidth - r.width - 6)), y: Math.max(6, Math.min(at.y, window.innerHeight - r.height - 6)) });
  }, [at]);
  // Focus once visible (hidden elements can't take focus).
  useEffect(() => {
    if (pos) box.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
  }, [pos]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const onKey = (e: React.KeyboardEvent) => {
    const items = [...(box.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled), [role=menuitemradio]:not(:disabled)") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => items[(n + items.length) % items.length]?.focus();
    if (e.key === "Escape" || e.key === "Tab") {
      onClose();
      returnFocus();
    }
    else if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i < 0 ? -1 : i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(-1);
    else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && items[i]?.role === "menuitemradio") {
      // Left/right walk the style buttons, like a segmented control.
      const radios = items.filter((x) => x.role === "menuitemradio");
      const j = radios.indexOf(items[i]) + (e.key === "ArrowRight" ? 1 : -1);
      radios[(j + radios.length) % radios.length]?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return createPortal(
    <div
      ref={box}
      role="menu"
      aria-label={label}
      className="fixed z-2100 w-[232px] panel py-1 text-[12.5px] shadow-[0_12px_32px_rgba(0,0,0,.5)]"
      style={{ left: pos?.x ?? at.x, top: pos?.y ?? at.y, visibility: pos ? "visible" : "hidden" }}
      onKeyDown={onKey}
      onContextMenu={(e) => (e.preventDefault(), e.stopPropagation())}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  );
}

export function Sep() {
  return <div className="my-1 h-px bg-line" role="separator" />;
}

export function Item({ icon: Icon, children, onClick, disabled, danger }: { icon: LucideIcon; children: React.ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button
      role="menuitem"
      tabIndex={-1}
      disabled={disabled}
      onClick={onClick}
      className={`w-full flex items-center gap-2 px-3 h-7 text-start hover:bg-raised focus:bg-raised outline-hidden disabled:opacity-40 disabled:hover:bg-transparent ${danger ? "hover:text-bad focus:text-bad" : ""}`}
    >
      <Icon size={13} className={`shrink-0 ${danger ? "" : "text-muted"}`} />
      {children}
    </button>
  );
}
