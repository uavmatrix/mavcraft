// The "move to" button on a gadget's or group's hover bar: to the Fly view,
// the map window or the gadget board, whichever it isn't on. With one place to
// go it moves at once; with more it lists them.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ArrowRightLeft } from "lucide-react";
import { MOVE_ICON, MOVE_KEY, type MoveTo } from "./GadgetMenu";

export function MoveButton({
  moves,
  title,
}: {
  moves: MoveTo[];
  title?: string;
}) {
  const { t } = useTranslation();
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  // Kept on screen: flipped above the button when it doesn't fit below, then clamped.
  const [top, setTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!at) return setTop(null);
    const h = list.current?.offsetHeight ?? 0;
    const b = btn.current?.getBoundingClientRect();
    const above = b ? b.top - 6 - h : at.y;
    const y = at.y + h > window.innerHeight - 4 && above >= 4 ? above : at.y;
    setTop(Math.max(4, Math.min(y, window.innerHeight - h - 4)));
  }, [at]);
  useEffect(() => {
    if (!at) return;
    const onDown = (e: MouseEvent) =>
      !list.current?.contains(e.target as Node) &&
      !btn.current?.contains(e.target as Node) &&
      setAt(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setAt(null);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [at]);
  if (!moves.length) return null;
  const one = moves.length === 1 ? moves[0] : null;
  const Icon = one ? MOVE_ICON[one.to] : ArrowRightLeft;
  const label = one ? t(MOVE_KEY[one.to]) : (title ?? t("gadgetMove.title"));
  return (
    <>
      <button
        ref={btn}
        className={`hover:text-fg ${at ? "text-fg" : ""}`}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => {
          if (one) return one.run();
          const r = btn.current!.getBoundingClientRect();
          setAt(
            at
              ? null
              : {
                  x: Math.min(r.left, window.innerWidth - 210),
                  y: r.bottom + 6,
                },
          );
        }}
        title={label}
        aria-label={label}
        aria-haspopup={one ? undefined : "menu"}
        data-gadget-move
      >
        <Icon size={11} />
      </button>
      {at &&
        createPortal(
          <div
            ref={list}
            role="menu"
            className="fixed z-[2000] w-[200px] max-h-[calc(100vh-8px)] overflow-y-auto panel py-1 text-[12px]"
            style={{ left: Math.max(4, at.x), top: top ?? at.y, visibility: top === null ? "hidden" : undefined }}
            // In a portal, but still inside the gadget's React tree: a press here must not start a drag on its hover bar.
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            data-move-menu
          >
            <div className="px-3 pt-0.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">
              {t("gadgetMove.title")}
            </div>
            {moves.map((m) => {
              const I = MOVE_ICON[m.to];
              return (
                <button
                  key={m.to}
                  role="menuitem"
                  className="w-full flex items-center gap-2 px-3 h-7 text-start hover:bg-raised"
                  onClick={() => {
                    setAt(null);
                    m.run();
                  }}
                  data-move-to={m.to}
                >
                  <I size={13} className="text-muted shrink-0" />
                  {t(MOVE_KEY[m.to])}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}
