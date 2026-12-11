// The right-click menu of a Setup, Tools or Parameters page in the
// navigation: open that page in a window of its own (lib/pageWindows.ts).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppWindow } from "lucide-react";
import { closePageMenu, openPageWindow, parsePageKey, pageTitle, usePageWindows } from "../lib/pageWindows";

export function PageMenu() {
  const { t } = useTranslation();
  const menu = usePageWindows((s) => s.menu);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!menu || !el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.max(4, Math.min(menu.x, window.innerWidth - r.width - 6)), top: Math.max(4, Math.min(menu.y, window.innerHeight - r.height - 6)) });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closePageMenu();
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", closePageMenu);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", closePageMenu);
    };
  }, [menu]);

  const page = menu ? parsePageKey(menu.key) : null;
  if (!menu || !page) return null;
  return (
    <div className="fixed inset-0 z-2100" onMouseDown={closePageMenu} onContextMenu={(e) => {
        e.preventDefault();
        closePageMenu();
      }}>
      <div
        ref={ref}
        role="menu"
        data-page-menu
        className="absolute panel bg-panel py-1 min-w-[200px] shadow-2xl text-[12.5px]"
        style={pos}
        onMouseDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div className="px-3 pt-0.5 pb-1 text-[10.5px] text-dim truncate">{pageTitle(page)}</div>
        <button
          role="menuitem"
          className="w-full flex items-center gap-2 text-start px-3 h-7 hover:bg-raised"
          onClick={() => {
            closePageMenu();
            void openPageWindow(menu.key);
          }}
        >
          <AppWindow size={13} strokeWidth={1.8} className="text-dim" />
          {t("pageWindow.open")}
        </button>
      </div>
    </div>
  );
}
