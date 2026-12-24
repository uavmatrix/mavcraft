// An "Export" button with a short menu of what to save (the log windows).
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download } from "lucide-react";
import { isPhone } from "../lib/platform";

/**
 * Where a menu under `button` goes, lined up with its end edge: placed on the
 * screen, because a toolbar that slides sideways (phones) cuts off what hangs below it.
 */
export function menuUnder(button: Element | null): React.CSSProperties {
  const r = button?.getBoundingClientRect();
  if (!r) return {};
  const rtl = document.documentElement.dir === "rtl";
  return { top: r.bottom + 4, ...(rtl ? { left: r.left } : { right: window.innerWidth - r.right }) };
}

export interface ExportChoice {
  id: string;
  label: string;
  run: () => void;
}

export function ExportMenu({ choices, className = "btn gap-1.5", size = 12, disabled }: { choices: ExportChoice[]; className?: string; size?: number; disabled?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  return (
    <div ref={ref} className="relative shrink-0">
      <button className={className} disabled={disabled} onClick={() => setOpen(!open)} aria-haspopup="menu" aria-expanded={open} title={t("appLog.exportTip")} data-export>
        <Download size={size} aria-hidden />
        <span className={isPhone ? "sr-only" : ""}>{t("appLog.export")}</span>
      </button>
      {open && (
        <div role="menu" style={menuUnder(ref.current)} className="fixed z-50 panel bg-panel py-1 flex flex-col whitespace-normal max-w-[calc(100vw-80px)] min-w-[200px] shadow-2xl text-[12px] normal-case tracking-normal">
          {choices.map((c) => (
            <button
              key={c.id}
              role="menuitem"
              className="w-full text-start px-3 h-7 hover:bg-raised text-fg"
              onClick={() => {
                setOpen(false);
                c.run();
              }}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
