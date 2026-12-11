import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { useBlocker } from "../lib/placement";
import { useApp } from "../lib/store";
import { useMessageLog, useMessagePrefs, type TextSize, type ToastPos } from "../lib/messageLog";
import { POPOUT } from "../lib/popout";
import { goView } from "../lib/calCancel";
import { useLogHeight } from "./Messages";
import { openSilenceMenu } from "./SilenceMenu";

const TONE = { info: "border-line", ok: "border-ok/60", warn: "border-warn/70", error: "border-bad/70" };
const DOT = { info: "bg-dim", ok: "bg-ok", warn: "bg-warn", error: "bg-bad" };

/** Where the stack sits for each Position setting; the side ones keep clear of the rails and open drawers. */
const PLACE: Record<ToastPos, string> = {
  "top-left": "top-[50px] items-start",
  top: "top-[50px] start-1/2 -translate-x-1/2 items-center",
  "top-right": "top-[50px] items-end",
  "bottom-left": "bottom-3 items-start",
  bottom: "bottom-3 start-1/2 -translate-x-1/2 items-center",
  "bottom-right": "bottom-3 items-end",
};
export const TOAST_PX: Record<TextSize, number> = { s: 11, m: 12, l: 14, xl: 16 };

export function Toasts() {
  const { t } = useTranslation();
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  const pos = useMessagePrefs((p) => p.position);
  const size = useMessagePrefs((p) => p.textSize);
  // The on-screen joystick bar steps above a toast instead of hiding under it.
  // Cards don't move for a toast: it goes away by itself.
  const box = useRef<HTMLDivElement>(null);
  // In the Fly view, pop-ups at the bottom sit just above the Messages strip.
  const logH = useLogHeight();
  const onFly = useApp((x) => x.view === "fly") && !POPOUT;
  const lift = onFly && pos.startsWith("bottom") ? { bottom: logH + 12 } : undefined;
  const rightDrawer = useApp((x) => (x.drawer ? (x.settings.drawerWidth ?? 340) : 0));
  const leftDrawer = useApp((x) => (x.appDrawer ? (x.settings.appDrawerWidth ?? 340) : 0));
  const side = pos.endsWith("left") ? { left: 64 + leftDrawer } : pos.endsWith("right") ? { right: `calc(var(--rail-w) + ${rightDrawer + 12}px)` } : undefined;
  useBlocker("toasts", box, { transient: true });
  const open = (id: number, item: number) => {
    dismiss(id);
    // The Messages panel is in the Fly view of the main window.
    void goView("fly").then((ok) => ok && useMessageLog.getState().goTo(item));
  };
  return (
    <div ref={box} className={`fixed z-1500 flex flex-col gap-1.5 pointer-events-none ${PLACE[pos]}`} style={{ fontSize: TOAST_PX[size], ...lift, ...side }}>
      {toasts.map((x) => {
        const linked = !POPOUT && x.item !== undefined;
        return (
          <div
            key={x.id}
            className={`pointer-events-auto flex items-center gap-2 max-w-[min(560px,80vw)] bg-panel border ${TONE[x.kind]} rounded-lg px-3 py-1.5 shadow-xl ${linked ? "cursor-pointer hover:bg-raised" : ""}`}
            title={linked ? `${t("messages.openInMessages")} · ${t("silence.rightClick")}` : t("silence.rightClick")}
            role={linked ? "button" : undefined}
            onClick={linked ? () => open(x.id, x.item!) : undefined}
            onContextMenu={(e) => openSilenceMenu(e, { text: x.raw, sysid: x.sysid, severity: x.severity, autopilot: !!x.autopilot })}
          >
            <i className={`w-[0.5em] h-[0.5em] rounded-full shrink-0 ${DOT[x.kind]}`} />
            <span className="flex-1">{x.text}</span>
            {x.count > 1 && <span className="px-1 rounded-sm bg-raised text-muted text-[0.85em] num">×{x.count}</span>}
            <button
              className="text-dim hover:text-fg"
              aria-label={t("common.close")}
              onClick={(e) => {
                e.stopPropagation();
                dismiss(x.id);
              }}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
