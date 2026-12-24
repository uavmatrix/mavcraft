import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { liftAbove, useBlocker, usePlacement } from "../lib/placement";
import { TOAST_VISIBLE, useApp, type Toast } from "../lib/store";
import { useMessageLog, useMessagePrefs, type TextSize, type ToastPos } from "../lib/messageLog";
import { POPOUT } from "../lib/popout";
import { SLIM } from "../lib/slimToasts";
import { goView } from "../lib/calCancel";
import { useLogHeight } from "./Messages";
import { usePlanDockH } from "../lib/planDock";
import { isMobile } from "../lib/platform";
import { openSilenceMenu } from "./SilenceMenu";

const TONE = { info: "border-line", ok: "border-ok/60", warn: "border-warn/70", error: "border-bad/70" };
const DOT = { info: "bg-dim", ok: "bg-ok", warn: "bg-warn", error: "bg-bad" };

/** Where the stack sits for each Position setting; the side ones keep clear of the rails and open drawers. */
const PLACE: Record<ToastPos, string> = {
  "top-left": "top-[50px] items-start",
  top: "top-[50px] left-1/2 -translate-x-1/2 items-center",
  "top-right": "top-[50px] items-end",
  "bottom-left": "bottom-[calc(var(--status-h)+0.75rem)] items-start",
  bottom: "bottom-[calc(var(--status-h)+0.75rem)] left-1/2 -translate-x-1/2 items-center",
  "bottom-right": "bottom-[calc(var(--status-h)+0.75rem)] items-end",
};
/** Fixed control bars along the bottom of the Fly view that pop-ups at the bottom rise above (the sub's cards). */
const BOTTOM_BARS = ["subLights", "subModes", "subStatus"];
/** Lines a grouped card shows before "+N more". */
const LINES = 4;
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
  // ...and above the sub's mode bar and cards there: a leak alarm must not hide Surface.
  const bars = usePlacement((p) => p.blockers);
  const [rise, setRise] = useState(0);
  const atBottom = onFly && pos.startsWith("bottom");
  useLayoutEffect(() => {
    const el = box.current;
    const r = el?.getBoundingClientRect();
    const cards = BOTTOM_BARS.flatMap((k) => (bars[k] ? [{ x: bars[k].left, y: bars[k].top, w: bars[k].w, h: bars[k].h }] : []));
    const next = atBottom && r && cards.length ? liftAbove(cards, r.left, r.right, r.height, window.innerHeight - logH - 12) : 0;
    if (next !== rise) setRise(next);
  });
  // Setup's 3D drone has what is missing before it can fly on its last line.
  const onSetup = useApp((x) => x.view === "setup") && !POPOUT && pos.startsWith("bottom");
  // On phones and tablets the Plan view's toolbar is at the bottom, with Write on it.
  const dockH = usePlanDockH();
  const onPlan = isMobile && dockH > 0 && pos.startsWith("bottom");
  const lift = atBottom ? { bottom: logH + 12 + rise } : onPlan ? { bottom: dockH + 12 } : onSetup ? { bottom: "calc(var(--status-h) + 56px)" } : undefined;
  const drawerW = useApp((x) => (x.drawer ? (x.settings.drawerWidth ?? 340) : 0));
  const appDrawerW = useApp((x) => (x.appDrawer ? (x.settings.appDrawerWidth ?? 340) : 0));
  // Every drawer is at the start on phones and tablets (Drawers.tsx).
  const rightDrawer = isMobile ? 0 : drawerW;
  const leftDrawer = isMobile ? drawerW || appDrawerW : appDrawerW;
  // Beside the flight buttons of a phone or tablet, never over them.
  const strip = onFly ? bars.flightStrip : undefined;
  const past = strip && (strip.left > window.innerWidth / 2 ? { right: `calc(${Math.round(window.innerWidth - strip.left + 8)}px - var(--safe-right, 0px))` } : { left: `calc(${Math.round(strip.left + strip.w + 8)}px - var(--safe-left, 0px))` });
  const side = past && (pos.endsWith("left") || pos.endsWith("right")) && ("right" in past) === pos.endsWith("right") ? past : pos.endsWith("left") ? { left: 64 + leftDrawer } : pos.endsWith("right") ? { right: `calc(var(--rail-w) + ${rightDrawer + 12}px)` } : undefined;
  useBlocker("toasts", box, { transient: true });
  const open = (id: number, item: number) => {
    dismiss(id);
    // The Messages panel is in the Fly view of the main window.
    void goView("fly").then((ok) => ok && useMessageLog.getState().goTo(item));
  };
  const [all, setAll] = useState(false);
  const hidden = all ? 0 : Math.max(0, toasts.length - TOAST_VISIBLE);
  const shown = hidden ? toasts.slice(hidden) : toasts;
  const silence = (e: React.MouseEvent, x: Toast, raw: string, severity: number) => openSilenceMenu(e, { text: raw, sysid: x.sysid, severity, autopilot: !!x.autopilot });
  const close = (x: Toast) => (
    <button
      className="text-dim hover:text-fg shrink-0"
      aria-label={t("common.close")}
      onClick={(e) => {
        e.stopPropagation();
        dismiss(x.id);
      }}
    >
      <X size={12} />
    </button>
  );
  const more = hidden > 0 && (
    <button type="button" className="pointer-events-auto px-2 py-0.5 rounded-full bg-panel border border-line text-muted hover:text-fg text-[0.85em] shadow-lg num" onClick={() => setAll(true)}>
      {t("messages.morePopups", { count: hidden })}
    </button>
  );
  // The Fleet and Messages windows show their alarms in a strip under the rows (AlarmStrip).
  if (SLIM) return null;
  const top = pos.startsWith("top");
  return (
    <div ref={box} data-toasts className={`fixed z-1500 flex flex-col gap-1.5 pointer-events-none ${PLACE[pos]}`} style={{ fontSize: TOAST_PX[size], ...lift, ...side }} onMouseLeave={() => all && setAll(false)}>
      {!top && more}
      {shown.map((x) => {
        const card = `pointer-events-auto max-w-[min(560px,80vw)] bg-panel border ${TONE[x.kind]} rounded-lg shadow-xl`;
        const lines = x.lines;
        if (lines && lines.length > 1) {
          // One vehicle's texts of one kind ("PreArm: …") as lines of one card.
          const extra = lines.length - LINES;
          const list = extra > 0 ? lines.slice(0, LINES - 1) : lines;
          const rest = extra > 0 ? lines.slice(LINES - 1) : [];
          return (
            <div key={x.id} className={`${card} px-3 py-1.5 min-w-[240px]`} onContextMenu={(e) => silence(e, x, x.raw, x.severity)}>
              <div className="flex items-center gap-2">
                <i className={`w-[0.5em] h-[0.5em] rounded-full shrink-0 ${DOT[x.kind]}`} />
                <span className="flex-1 font-medium truncate">{x.title || t("messages.source.autopilot")}</span>
                <span className="px-1 rounded-sm bg-raised text-muted text-[0.85em] num">{lines.length}</span>
                {close(x)}
              </div>
              <ul className="mt-0.5 ps-[1.1em]">
                {list.map((l) => {
                  const go = !POPOUT && l.item !== undefined;
                  return (
                    <li key={l.raw} onContextMenu={(e) => silence(e, x, l.raw, l.severity)}>
                      <button
                        type="button"
                        disabled={!go}
                        className={`w-full flex items-center gap-1.5 leading-snug py-px text-start text-muted ${go ? "hover:text-fg" : "cursor-default"}`}
                        title={go ? `${t("messages.openInMessages")} · ${t("silence.rightClick")}` : t("silence.rightClick")}
                        onClick={go ? () => open(x.id, l.item!) : undefined}
                      >
                        <span className={`w-[0.3em] h-[0.3em] rounded-full shrink-0 ${DOT[l.severity <= 3 ? "error" : l.severity === 4 ? "warn" : "info"]}`} />
                        <span className="truncate">{l.text}</span>
                      </button>
                    </li>
                  );
                })}
                {rest.length > 0 && (
                  <li>
                    <button
                      type="button"
                      disabled={POPOUT || rest[0].item === undefined}
                      className="py-px text-dim text-[0.9em] enabled:hover:text-fg"
                      title={!POPOUT ? t("messages.openInMessages") : undefined}
                      onClick={() => rest[0].item !== undefined && open(x.id, rest[0].item)}
                    >
                      {t("messages.moreLines", { count: rest.length })}
                    </button>
                  </li>
                )}
              </ul>
            </div>
          );
        }
        const item = lines ? lines[0].item : x.item;
        const linked = !POPOUT && item !== undefined;
        // A grouped card with one text reads "David PI5 · PreArm  Compass not calibrated".
        const head = lines ? x.title : "";
        const text = lines ? lines[0].text : x.text;
        return (
          <div
            key={x.id}
            className={`${card} flex items-center gap-2 px-3 py-1.5 ${linked ? "cursor-pointer hover:bg-raised" : ""}`}
            title={linked ? `${t("messages.openInMessages")} · ${t("silence.rightClick")}` : t("silence.rightClick")}
            role={linked ? "button" : undefined}
            onClick={linked ? () => open(x.id, item!) : undefined}
            onContextMenu={(e) => (lines ? silence(e, x, lines[0].raw, lines[0].severity) : silence(e, x, x.raw, x.severity))}
          >
            <i className={`w-[0.5em] h-[0.5em] rounded-full shrink-0 ${DOT[x.kind]}`} />
            {head && <span className="text-muted shrink-0">{head}</span>}
            <span className="flex-1">{text}</span>
            {!lines && x.count > 1 && <span className="px-1 rounded-sm bg-raised text-muted text-[0.85em] num">×{x.count}</span>}
            {x.action && (
              <button
                type="button"
                className="shrink-0 rounded-sm px-1 font-semibold text-primary hover:underline"
                onClick={(e) => {
                  e.stopPropagation();
                  dismiss(x.id);
                  x.action!.run();
                }}
              >
                {x.action.label}
              </button>
            )}
            {close(x)}
          </div>
        );
      })}
      {top && more}
    </div>
  );
}
