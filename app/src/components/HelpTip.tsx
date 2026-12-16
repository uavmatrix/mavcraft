// A small "?" next to a control: hover, focus or tap it for a short
// explanation. The bubble is fixed-positioned so dialogs never clip it.
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CircleHelp } from "lucide-react";

export function HelpTip({ text, label }: { text: string; label?: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<{ x: number; y: number; below: boolean } | null>(null);
  const show = () => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const below = r.top < 140;
    setAt({ x: Math.min(Math.max(r.left + r.width / 2, 150), window.innerWidth - 150), y: below ? r.bottom + 6 : r.top - 6, below });
  };
  const hide = () => setAt(null);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className="inline-flex items-center text-dim hover:text-text focus-visible:text-text align-middle"
        aria-label={label ?? text}
        data-help-tip
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (at) hide();
          else show();
        }}
      >
        <CircleHelp size={12} />
      </button>
      {at &&
        createPortal(
          <div
            role="tooltip"
            className="fixed z-[3000] w-[280px] -translate-x-1/2 rounded-md border border-line bg-panel px-2.5 py-2 text-[11.5px] leading-snug text-text shadow-lg pointer-events-none"
            style={{ left: at.x, top: at.y, transform: `translate(-50%, ${at.below ? "0" : "-100%"})` }}
          >
            {text}
          </div>,
          document.body,
        )}
    </>
  );
}
