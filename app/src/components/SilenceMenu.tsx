// The right-click menu of a message (a pop-up, a row or an Active now card in
// Messages): silence it for a while, unsilence it, or mute it for good.
// Safety alarms get short silences only, and ask to confirm (lib/silence.ts).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { Bell, BellOff, ShieldAlert } from "lucide-react";
import { useApp } from "../lib/store";
import { vehicleName } from "../lib/fleet";
import { setMuted, useMessagePrefs } from "../lib/messageLog";
import { SAFETY_MAX_MIN, choices, findSilence, isSafety, leftText, silence, silenceKey, unsilenceText, useSilences, type SilenceFor } from "../lib/silence";

export interface SilenceTarget {
  text: string;
  sysid: number | null;
  severity: number;
}

interface MenuState {
  menu: (SilenceTarget & { x: number; y: number }) | null;
}
const useMenu = create<MenuState>(() => ({ menu: null }));

/** Open the menu at the pointer (an onContextMenu handler). */
export function openSilenceMenu(e: { clientX: number; clientY: number; preventDefault: () => void; stopPropagation: () => void }, target: SilenceTarget) {
  e.preventDefault();
  e.stopPropagation();
  useMenu.setState({ menu: { ...target, x: e.clientX, y: e.clientY } });
}

const close = () => useMenu.setState({ menu: null });

/** Close pop-ups of this text now that it is silenced (any vehicle when sysid is null). */
function dismissShown(text: string, sysid: number | null) {
  const s = useApp.getState();
  const k = silenceKey(text);
  for (const x of s.toasts) if (silenceKey(x.raw) === k && (sysid === null || x.sysid === sysid)) s.dismissToast(x.id);
}

export function SilenceMenu() {
  const { t } = useTranslation();
  const menu = useMenu((s) => s.menu);
  const muted = useMessagePrefs((p) => p.muted);
  const { list, now } = useSilences();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const [pending, setPending] = useState<string | null>(null);

  useLayoutEffect(() => {
    setPending(null);
    const el = ref.current;
    if (!menu || !el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.max(4, Math.min(menu.x, window.innerWidth - r.width - 6)), top: Math.max(4, Math.min(menu.y, window.innerHeight - r.height - 6)) });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  if (!menu) return null;
  const safety = isSafety(menu.severity, menu.text);
  const current = findSilence(menu.text, menu.sysid, now, list);
  const isMuted = muted.includes(menu.text);
  const label = (c: SilenceFor) => ("flight" in c ? t("silence.flight") : c.min < 60 ? t("silence.minutes", { count: c.min }) : t("silence.hours", { count: c.min / 60 }));
  const keyOf = (c: SilenceFor) => ("flight" in c ? "flight" : String(c.min));
  const pick = (c: SilenceFor) => {
    const k = keyOf(c);
    // A safety alarm: the first click asks, the second silences.
    if (safety && pending !== k) return setPending(k);
    if (silence(menu.text, menu.sysid, menu.severity, c)) dismissShown(menu.text, menu.sysid);
    close();
  };
  const item = "w-full flex items-center gap-2 text-start px-3 h-7 hover:bg-raised";
  return (
    <div
      className="fixed inset-0 z-2100"
      onMouseDown={close}
      onContextMenu={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div
        ref={ref}
        role="menu"
        data-silence-menu
        className="absolute panel bg-panel py-1 w-[260px] shadow-2xl text-[12.5px]"
        style={pos}
        onMouseDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div className="px-3 pt-0.5 pb-1 text-[10.5px] text-dim">
          <div className="truncate" title={menu.text}>
            {menu.text}
          </div>
          <div>{menu.sysid !== null ? vehicleName(menu.sysid) : t("silence.anyVehicle")}</div>
        </div>
        {current && (
          <>
            <div className="px-3 h-7 flex items-center gap-2 text-warn">
              <BellOff size={13} strokeWidth={1.8} />
              {current.flight ? t("silence.silencedFlight") : t("silence.silencedLeft", { left: leftText(current.until - now) })}
            </div>
            <button
              role="menuitem"
              className={item}
              onClick={() => {
                unsilenceText(menu.text, menu.sysid);
                close();
              }}
            >
              <Bell size={13} strokeWidth={1.8} className="text-dim" />
              {t("silence.unsilence")}
            </button>
            <div className="my-1 border-t border-line/60" />
          </>
        )}
        {safety && (
          <div className="mx-2 mb-1 px-2 py-1 rounded-sm bg-bad/10 text-[11px] text-muted flex gap-1.5">
            <ShieldAlert size={13} className="text-bad shrink-0 mt-px" />
            <span>{t("silence.safetyNote", { max: SAFETY_MAX_MIN })}</span>
          </div>
        )}
        {choices(safety).map((c) => {
          const k = keyOf(c);
          const ask = pending === k;
          return (
            <button key={k} role="menuitem" data-silence={k} className={`${item} ${ask ? "bg-bad/15 text-bad font-semibold" : ""}`} onClick={() => pick(c)}>
              <BellOff size={13} strokeWidth={1.8} className={ask ? "" : "text-dim"} />
              {ask ? t("silence.confirm", { what: label(c) }) : t(current ? "silence.changeTo" : "silence.for", { what: label(c) })}
            </button>
          );
        })}
        {(!safety || isMuted) && (
          <>
            <div className="my-1 border-t border-line/60" />
            <button
              role="menuitem"
              className={item}
              title={t("messages.muteHelp")}
              onClick={() => {
                setMuted(menu.text, !isMuted);
                if (!isMuted) dismissShown(menu.text, null);
                close();
              }}
            >
              {isMuted ? <Bell size={13} strokeWidth={1.8} className="text-dim" /> : <BellOff size={13} strokeWidth={1.8} className="text-dim" />}
              {t(isMuted ? "messages.unmute" : "silence.muteAlways")}
            </button>
          </>
        )}
        <div className="px-3 pt-1 text-[10.5px] text-dim">{t("silence.stillListed")}</div>
      </div>
    </div>
  );
}
