// The right-click menu of a message (a pop-up, a row or an Active now card in
// Messages): silence it for a while, unsilence it, or mute it for good.
// Safety alarms get short silences only while their vehicle is armed
// (lib/silence.ts). The last items open the Messages settings: the pop-ups
// section (size, position, how long), or the row that turns them off.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { Bell, BellOff, MessageSquareOff, Settings2, ShieldAlert } from "lucide-react";
import { useApp } from "../lib/store";
import { useFleet, vehicleName } from "../lib/fleet";
import { setMuted, useMessagePrefs } from "../lib/messageLog";
import { SAFETY_MAX_MIN, choices, findSilence, isArmed, isSafety, leftText, maxMinutes, mayMute, silence, silenceKey, unsilenceText, useSilences, type SilenceFor } from "../lib/silence";
import { revealSetting } from "../lib/settingsIndex";

export interface SilenceTarget {
  text: string;
  sysid: number | null;
  severity: number;
  /** An autopilot text (STATUSTEXT): "Turn off pop-ups" goes to that setting. */
  autopilot?: boolean;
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
  s.dropToastLines((raw, from) => silenceKey(raw) === k && (sysid === null || from === sysid));
}

export function SilenceMenu() {
  const { t } = useTranslation();
  const menu = useMenu((s) => s.menu);
  const muted = useMessagePrefs((p) => p.muted);
  const { list, now } = useSilences();
  const vehicles = useFleet((f) => f.vehicles);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });

  useLayoutEffect(() => {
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
  // Its vehicle armed (any vehicle, for a message from no vehicle in particular).
  const armed = vehicles.some((v) => v.armed && (menu.sysid === null || v.sysid === menu.sysid)) || isArmed(menu.sysid);
  const max = maxMinutes(menu.severity, menu.text, armed);
  const safety = isSafety(menu.severity, menu.text);
  const current = findSilence(menu.text, menu.sysid, now, list);
  const isMuted = muted.includes(menu.text);
  const label = (c: SilenceFor) => ("flight" in c ? t("silence.flight") : c.min < 60 ? t("silence.minutes", { count: c.min }) : t("silence.hours", { count: c.min / 60 }));
  const keyOf = (c: SilenceFor) => ("flight" in c ? "flight" : String(c.min));
  const pick = (c: SilenceFor) => {
    const done = silence(menu.text, menu.sysid, menu.severity, c, Date.now(), armed);
    close();
    if (!done) return;
    dismissShown(menu.text, menu.sysid);
    // Say it took: the next repeat won't pop up to show it.
    useApp.getState().toast("ok", t("silence.done", { what: label(c), text: menu.text }), { popupFrom: "info" });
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
        // Escape closes this menu only, not the drawer under it.
        data-modal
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
            <span>{armed ? t("silence.safetyNote", { max: SAFETY_MAX_MIN }) : t("silence.benchNote")}</span>
          </div>
        )}
        {choices(max).map((c) => (
          <button key={keyOf(c)} role="menuitem" data-silence={keyOf(c)} className={item} onClick={() => pick(c)}>
            <BellOff size={13} strokeWidth={1.8} className="text-dim" />
            {t(current ? "silence.changeTo" : "silence.for", { what: label(c) })}
          </button>
        ))}
        {mayMute(menu.severity, menu.text, isMuted) && (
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
        <div className="my-1 border-t border-line/60" />
        <button
          role="menuitem"
          data-popups-off
          className={item}
          onClick={() => {
            close();
            useApp.getState().showDrawer("alerts");
            revealSetting(t(menu.autopilot ? "messages.settingsPane.autopilotFrom" : "messages.settingsPane.popupFrom"));
          }}
        >
          <MessageSquareOff size={13} strokeWidth={1.8} className="text-dim" />
          {t("silence.popupsOff")}
        </button>
        <button
          role="menuitem"
          data-message-settings
          className={item}
          onClick={() => {
            close();
            useApp.getState().showDrawer("alerts");
            revealSetting(t("messages.settingsPane.popups"));
          }}
        >
          <Settings2 size={13} strokeWidth={1.8} className="text-dim" />
          {t("silence.settings")}
        </button>
        <div className="px-3 pt-1 text-[10.5px] text-dim">{t("silence.stillListed")}</div>
      </div>
    </div>
  );
}
