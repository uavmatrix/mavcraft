// Keyboard shortcuts: a dialog listing every binding, grouped, so new ones can
// be added to SHORTCUTS in lib/help.ts without growing a drawer. Opened by ?,
// the Help drawer's "Show shortcuts" button or the ⌘K palette.
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { SHORTCUTS, SHORTCUT_GROUPS } from "../lib/help";
import { useApp } from "../lib/store";

export function ShortcutsDialog() {
  const { t } = useTranslation();
  const open = useApp((s) => s.shortcutsOpen);
  const set = useApp((s) => s.set);

  useEffect(() => {
    if (!open) return;
    const close = () => set({ shortcutsOpen: false });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, set]);

  if (!open) return null;
  const close = () => set({ shortcutsOpen: false });

  return (
    <div className="fixed inset-0 z-2500 bg-black/45 grid place-items-center p-4" onMouseDown={close}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
        className="panel bg-panel shadow-2xl flex flex-col w-full max-w-[560px] max-h-[86vh]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-4 pt-3.5 pb-2.5 border-b border-line/70">
          <div id="shortcuts-title" className="flex-1 text-[14px] font-semibold">
            {t("app.shortcutsTitle")}
          </div>
          <button className="text-dim hover:text-fg" onClick={close} aria-label={t("common.close")}>
            <X size={15} />
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-auto px-4 py-3 flex flex-col gap-4">
          {SHORTCUT_GROUPS.map((g) => {
            const rows = SHORTCUTS.filter((k) => k.group === g);
            if (rows.length === 0) return null;
            return (
              <section key={g} aria-labelledby={`shortcuts-${g}`}>
                <h3 id={`shortcuts-${g}`} className="text-[10.5px] font-bold tracking-wide uppercase text-dim mb-1.5">
                  {t(`app.shortcutGroup.${g}`)}
                </h3>
                <ul className="flex flex-col">
                  {rows.map((k) => (
                    <li key={k.keys + k.label} className="flex items-center gap-3 py-1 text-xs">
                      <span className="flex-1 text-muted">{t(k.label)}</span>
                      <span className="kbd">{k.keys}</span>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
