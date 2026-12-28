// Messages: autopilot texts from every vehicle and the app's own warnings and
// errors (refused commands, alerts), docked as a full-width strip at the bottom
// of the Fly view. Filters by level, vehicle and text; repeats fold into one row
// with a count; "Active now" keeps current problems in view. A pop-up opens its
// row here.
import { isMobile, isPhone } from "../lib/platform";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { AlertTriangle, BellOff, Bell, Check, ChevronDown, ChevronUp, Copy, Info, Search, Settings2, SquareArrowOutUpRight, XCircle } from "lucide-react";
import { useApp } from "../lib/store";
import { useFleet, vehicleName } from "../lib/fleet";
import { batteryAlert, useAlerts } from "../lib/alerts";
import { alertText } from "../lib/alertsBridge";
import { activeRows, groupRows, levelOf, setMuted, useMessageLog, useMessagePrefs, type Level, type LogItem, type LogRow, type Silence, type TextSize } from "../lib/messageLog";
import { findSilence, leftText, mayMute, useSilences } from "../lib/silence";
import { openSilenceMenu } from "./SilenceMenu";
import { ResizeGrip } from "./ResizeGrip";
import { ExportMenu } from "./ExportMenu";
import { exportText, fileStamp, messagesCsv, messagesText } from "../lib/logExport";
import { MESSAGES_PAGE, openPageMenu, openPageWindow, usePageWindows } from "../lib/pageWindows";
import { messagesPoppedOut } from "../lib/messageLogSync";

export const LOG_CLOSED_H = 26;
const LOG_MIN_H = 70;

/** Row text size for each Text size setting. */
export const ROW_PX: Record<TextSize, number> = { s: 10.5, m: 11.5, l: 13, xl: 15 };

/** Height of the log strip: the saved height when open, the title bar when closed, nothing while it is in its own window. */
export function useLogHeight() {
  const popped = usePageWindows((s) => messagesPoppedOut(s.open));
  // A phone keeps at least 60 % of its short screen for the view. Phones and tablets have no strip
  // when it is closed: the top bar's message button opens it.
  return useApp((s) => (popped ? 0 : s.settings.logOpen ? (isPhone ? Math.min(s.settings.logH, Math.round(window.innerHeight * 0.4)) : s.settings.logH) : isMobile ? 0 : LOG_CLOSED_H));
}

const TONE: Record<Level, string> = { critical: "text-bad", warning: "text-warn", info: "" };

export function fmtClock(ms: number) {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

function levelIcon(level: Level, size = 12) {
  if (level === "critical") return <XCircle size={size} className="text-bad shrink-0" />;
  if (level === "warning") return <AlertTriangle size={size} className="text-warn shrink-0" />;
  return <Info size={size} className="text-dim shrink-0" />;
}

/** Everything the panel lists, newest first. */
export function useLogRows() {
  const autopilot = useMessageLog((l) => l.autopilot);
  const app = useMessageLog((l) => l.app);
  const group = useMessagePrefs((p) => p.groupRepeats);
  const windowSec = useMessagePrefs((p) => p.groupWindowSec);
  return useMemo(() => groupRows([...autopilot, ...app], group, windowSec * 1000), [autopilot, app, group, windowSec]);
}

/** Warnings and errors nobody has read yet. */
export function useUnreadMessages() {
  const rows = useLogRows();
  const readAt = useMessageLog((l) => l.readAt);
  const unread = rows.filter((r) => r.last > readAt && r.item.severity <= 4);
  return { count: unread.length, critical: unread.some((r) => r.item.severity <= 3) };
}

type LevelFilter = "all" | Level;

/** `windowed`: the panel in a window of its own (lib/pageWindows.ts "messages"): always open, fills the window. */
export function Messages({ windowed = false }: { windowed?: boolean } = {}) {
  const { t } = useTranslation();
  const logOpen = useApp((s) => s.settings.logOpen);
  const open = windowed || logOpen;
  const height = useLogHeight();
  const setSettings = useApp((s) => s.setSettings);
  const rows = useLogRows();
  const readAt = useMessageLog((l) => l.readAt);
  const markRead = useMessageLog((l) => l.markRead);
  const focus = useMessageLog((l) => l.focus);
  const prefs = useMessagePrefs();
  const [level, setLevel] = useState<LevelFilter>("all");
  const [vehicle, setVehicle] = useState<number | "all">("all");
  const [q, setQ] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const { list: silences, now: silenceNow } = useSilences();

  const counts = useMemo(() => {
    const c = { critical: 0, warning: 0, info: 0 };
    for (const r of rows) c[levelOf(r.item.severity)] += r.count;
    return c;
  }, [rows]);
  const total = counts.critical + counts.warning + counts.info;
  const vehicles = useMemo(() => [...new Set(rows.map((r) => r.item.sysid).filter((x): x is number => x !== null))].sort((a, b) => a - b), [rows]);
  const manyVehicles = vehicles.length > 1;
  const needle = q.trim().toLowerCase();
  const shown = rows.filter(
    (r) => (level === "all" || levelOf(r.item.severity) === level) && (vehicle === "all" || r.item.sysid === vehicle) && (!needle || r.item.text.toLowerCase().includes(needle)),
  );
  const unread = rows.filter((r) => r.last > readAt && r.item.severity <= 4);
  const unreadCrit = unread.some((r) => r.item.severity <= 3);
  const latest = rows[0];

  // A pop-up was clicked: open the panel on its row and flash it.
  useEffect(() => {
    if (!focus) return;
    const row = rows.find((r) => r.ids.includes(focus.id));
    if (!row) return;
    setLevel("all");
    setVehicle("all");
    setQ("");
    setExpanded(row.key);
    setFlash(row.key);
    if (!windowed && !useApp.getState().settings.logOpen) setSettings({ logOpen: true });
    useMessageLog.setState({ focus: null });
    const tm = setTimeout(() => setFlash(null), 2400);
    // After the panel has opened and rendered the row.
    requestAnimationFrame(() => requestAnimationFrame(() => list.current?.querySelector(`[data-row="${CSS.escape(row.key)}"]`)?.scrollIntoView({ block: "center" })));
    return () => clearTimeout(tm);
    // Only a new request moves the panel, not new messages.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.n]);

  if (!open && isMobile) return null;
  return (
    // Full width: runs under the drawer tab rail to the window edge, like the map above it.
    // On phones and tablets it leaves the flight buttons under the thumb free.
    <div
      className={windowed ? "absolute inset-0 bg-panel flex flex-col" : `absolute start-0 bottom-0 z-650 bg-panel/95 border-t border-line flex flex-col ${isMobile ? "end-[76px] border-e" : "-end-(--rail-w)"}`}
      style={windowed ? undefined : { height }}
      data-messages={windowed ? "window" : ""}
    >
      {open && !windowed && !isPhone && <ResizeHandle />}
      <div
        className={`flex items-center gap-2 text-[10.5px] text-dim ps-3 pe-2 shrink-0 border-b border-line/60 ${isMobile ? "h-10" : "h-[25px]"}`}
        onContextMenu={windowed || isMobile ? undefined : (e) => openPageMenu(e, MESSAGES_PAGE)}
      >
        {/* A phone has no room for the count: the filter's All shows it. */}
        <button
          hidden={isPhone}
          className={`${isPhone ? "" : "flex"} items-center gap-2 min-w-0 h-full`}
          onClick={windowed ? undefined : () => setSettings({ logOpen: !open })}
          title={windowed ? undefined : t(open ? "messages.collapse" : "messages.expand")}
        >
          <span className="font-semibold uppercase tracking-wider shrink-0">{t("messages.title", { count: total })}</span>
          {unread.length > 0 && (
            <span className={`shrink-0 px-1.5 rounded-sm text-[10px] font-semibold num ${unreadCrit ? "bg-bad text-white" : "bg-warn text-black"}`} title={t("messages.unread", { count: unread.length })}>
              {unread.length}
            </span>
          )}
          {!open && latest && (
            <span className={`truncate normal-case tracking-normal text-[11px] ${TONE[levelOf(latest.item.severity)]}`}>
              {rowText(latest.item)}
              {latest.count > 1 && ` ×${latest.count}`}
            </span>
          )}
        </button>
        {open && (
          <>
            <div className={`seg shrink-0 ${isPhone ? "" : "ms-2"}`} role="group" aria-label={t("messages.levelFilter")}>
              <button data-on={level === "all"} onClick={() => setLevel("all")}>
                {t("messages.all")} <span className="num opacity-70">{total}</span>
              </button>
              {(["critical", "warning", "info"] as const).map((lv) => (
                <button key={lv} data-on={level === lv} title={t(`messages.level.${lv}`)} aria-label={t(`messages.level.${lv}`)} onClick={() => setLevel(level === lv ? "all" : lv)} className="flex items-center gap-1">
                  <i className={`w-1.5 h-1.5 rounded-full ${lv === "critical" ? "bg-bad" : lv === "warning" ? "bg-warn" : "bg-dim"}`} />
                  {!isPhone && t(`messages.level.${lv}`)} <span className="num opacity-70">{counts[lv]}</span>
                </button>
              ))}
            </div>
            {manyVehicles && (
              <select className="input h-6 py-0 text-xs w-32" value={vehicle} onChange={(e) => setVehicle(e.target.value === "all" ? "all" : Number(e.target.value))} aria-label={t("messages.vehicle")}>
                <option value="all">{t("messages.allVehicles")}</option>
                {vehicles.map((v) => (
                  <option key={v} value={v}>
                    {vehicleName(v)}
                  </option>
                ))}
              </select>
            )}
            <label className="flex items-center gap-1 h-6 px-2 rounded-md border border-line w-44 shrink min-w-20">
              <Search size={11} className="shrink-0" />
              <input className="bg-transparent outline-none text-xs text-fg w-full normal-case" placeholder={t("messages.filter")} value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
            <span className="flex-1" />
            <ExportMenu
              className="btn h-6 text-xs px-2 gap-1"
              disabled={shown.length === 0}
              choices={[
                { id: "txt", label: t("appLog.exportText"), run: () => void exportText(`mavcraft-messages-${fileStamp()}.txt`, messagesText(shown, vehicleName)) },
                { id: "csv", label: t("appLog.exportCsv"), run: () => void exportText(`mavcraft-messages-${fileStamp()}.csv`, messagesCsv(shown, vehicleName)) },
              ]}
            />
            {unread.length > 0 && (
              <button className="btn h-6 text-xs px-2 shrink-0" title={t("messages.markRead")} aria-label={t("messages.markRead")} onClick={markRead}>
                <Check size={isPhone ? 16 : 12} /> {!isPhone && t("messages.markRead")}
              </button>
            )}
          </>
        )}
        {!open && <span className="flex-1" />}
        {silences.length > 0 && (
          <button
            className="flex items-center gap-1 h-6 px-1.5 rounded-sm text-warn hover:bg-raised shrink-0"
            onClick={() => useApp.getState().showDrawer("alerts")}
            title={t("silence.chipHelp")}
            data-silenced-chip
          >
            <BellOff size={11} /> {t("silence.chip", { count: silences.length })}
          </button>
        )}
        <button className="h-6 w-6 grid place-items-center hover:text-fg" onClick={() => useApp.getState().showDrawer("alerts")} title={t("messages.settings")} aria-label={t("messages.settings")}>
          <Settings2 size={12} />
        </button>
        {!windowed && !isMobile && (
          <button
            className="h-6 w-6 grid place-items-center hover:text-fg"
            data-testid="popout-messages"
            onClick={() => void openPageWindow(MESSAGES_PAGE)}
            title={t("messages.popOut")}
            aria-label={t("messages.popOut")}
          >
            <SquareArrowOutUpRight size={12} strokeWidth={1.9} />
          </button>
        )}
        {!windowed && (
          <button className="h-6 w-6 grid place-items-center hover:text-fg" onClick={() => setSettings({ logOpen: !open })} aria-label={t(open ? "messages.collapse" : "messages.expand")}>
            {open ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
          </button>
        )}
      </div>
      {open && (
        <div className="flex-1 flex min-h-0">
          {prefs.showActive && <ActiveNow rows={rows} silences={silences} onPick={(r) => useMessageLog.getState().goTo(r.item.id)} />}
          <div ref={list} className="flex-1 overflow-y-auto py-0.5 select-text" style={{ fontSize: ROW_PX[prefs.textSize] }}>
            {shown.length === 0 && <div className="px-3 py-1 text-dim text-[11px]">{t(rows.length ? "messages.noMatch" : "messages.none")}</div>}
            {shown.map((r) =>
              logRow(t, r, {
                manyVehicles,
                open: expanded === r.key,
                flash: flash === r.key,
                unread: r.last > readAt && r.item.severity <= 4,
                muted: prefs.muted.includes(r.item.raw ?? r.item.text),
                silence: findSilence(r.item.raw ?? r.item.text, r.item.sysid, silenceNow, silences),
                now: silenceNow,
                toggle: () => {
                  setExpanded(expanded === r.key ? null : r.key);
                  markRead();
                },
              }),
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** The text as listed: a fleet vehicle's text without its name (that has a column). */
function rowText(it: LogItem) {
  return it.text;
}

function sourceLabel(t: TFunction, it: LogItem) {
  return t(`messages.source.${it.source}`);
}

interface RowFlags {
  manyVehicles: boolean;
  open: boolean;
  flash: boolean;
  unread: boolean;
  muted: boolean;
  /** Silenced for a while (right-click menu). */
  silence?: Silence;
  now: number;
  toggle: () => void;
}

const target = (it: LogItem) => ({ text: it.raw ?? it.text, sysid: it.sysid, severity: it.severity, autopilot: it.source === "autopilot" });

/** "Silenced, 4 min left" in a row or card. */
function silencedTag(t: TFunction, s: Silence, now: number) {
  return (
    <span className="flex items-center gap-1 text-warn" title={t("silence.chipHelp")} data-silenced>
      <BellOff size={11} />
      {s.flight ? t("silence.untilDisarmed") : t("silence.left", { left: leftText(s.until - now) })}
    </span>
  );
}

export function logRow(t: TFunction, r: LogRow, f: RowFlags) {
  const lv = levelOf(r.item.severity);
  // A phone has no room for where it came from and how often: they squeezed the text out. A tap opens the row with both.
  const cols = isPhone
    ? f.manyVehicles ? "grid-cols-[5.5em_1.2em_5em_1fr_auto]" : "grid-cols-[5.5em_1.2em_1fr_auto]"
    : f.manyVehicles ? "grid-cols-[5.5em_1.2em_6.5em_6em_1fr_auto]" : "grid-cols-[5.5em_1.2em_6em_1fr_auto]";
  const textCol = 3 + (f.manyVehicles ? 1 : 0) + (isPhone ? 0 : 1);
  const bg = f.flash ? "bg-primary/20" : f.open ? (lv === "critical" ? "bg-bad/8" : lv === "warning" ? "bg-warn/6" : "bg-raised/60") : "hover:bg-raised/50";
  const edge = f.open || f.unread ? (lv === "critical" ? "border-bad" : lv === "warning" ? "border-warn" : "border-line") : "border-transparent";
  return (
    <div
      key={r.key}
      data-row={r.key}
      className={`border-s-2 ${edge} ${bg} transition-colors duration-700 ${f.muted || f.silence ? "opacity-55" : ""}`}
      onContextMenu={(e) => openSilenceMenu(e, target(r.item))}
    >
      <div className={`grid ${cols} items-center gap-x-2 ps-2.5 pe-3 min-h-[1.9em] cursor-default`} onClick={f.toggle}>
        <span className="num text-dim text-[0.92em]">{fmtClock(r.last)}</span>
        {levelIcon(lv, 12)}
        {f.manyVehicles && <span className="truncate text-muted">{r.item.sysid !== null ? vehicleName(r.item.sysid) : "—"}</span>}
        {!isPhone && <span className="truncate text-dim text-[0.92em]">{sourceLabel(t, r.item)}</span>}
        <span className={`${f.open ? "font-semibold" : ""} ${TONE[lv]} ${f.open ? "whitespace-normal" : isPhone ? "line-clamp-2 break-words" : "truncate"}`}>{rowText(r.item)}</span>
        <span className="flex items-center gap-2 justify-end text-dim text-[0.9em] whitespace-nowrap">
          {r.count > 1 && <span className="px-1 rounded-sm bg-raised text-muted num">×{r.count}</span>}
          {!isPhone && r.count > 1 && r.every !== null && <span>{t("messages.every", { s: fmtEvery(r.every) })}</span>}
          {f.silence ? silencedTag(t, f.silence, f.now) : f.muted && <BellOff size={11} />}
        </span>
      </div>
      {f.open && (
        <div className={`grid ${cols} gap-x-2 ps-2.5 pe-3`}>
          <div style={{ gridColumn: `${textCol} / -1` }}>{details(t, r, f)}</div>
        </div>
      )}
    </div>
  );
}

function fmtEvery(s: number) {
  return s < 10 ? s.toFixed(1).replace(/\.0$/, "") : String(Math.round(s));
}

function details(t: TFunction, r: LogRow, f: RowFlags) {
  const text = r.item.text;
  return (
    <div className="pb-2 text-[0.92em] text-muted">
      {r.item.detail && <div className="mb-1 whitespace-pre-line text-fg">{r.item.detail}</div>}
      <div>
        {r.count > 1
          ? t("messages.seenMany", { first: fmtClock(r.first), last: fmtClock(r.last), count: r.count })
          : t("messages.seenOnce", { at: fmtClock(r.first) })}
        {isPhone && r.count > 1 && r.every !== null && ` · ${t("messages.every", { s: fmtEvery(r.every) })}`}
        {" · "}
        {sourceLabel(t, r.item)}
        {r.item.sysid !== null && ` · ${vehicleName(r.item.sysid)}`}
      </div>
      <div className="flex gap-1.5 mt-1.5">
        <button className="btn h-6 text-xs px-2" onClick={() => void navigator.clipboard?.writeText(text)}>
          <Copy size={12} /> {t("messages.copy")}
        </button>
        <button
          className="btn h-6 text-xs px-2"
          data-silence-button
          onClick={(e) => {
            const b = e.currentTarget.getBoundingClientRect();
            openSilenceMenu({ clientX: b.left, clientY: b.bottom + 2, preventDefault: () => {}, stopPropagation: () => e.stopPropagation() }, target(r.item));
          }}
        >
          <BellOff size={12} /> {t("silence.silence")}
        </button>
        {/* A safety alarm can only be silenced for a few minutes, as in its menu. */}
        {mayMute(r.item.severity, r.item.raw ?? text, f.muted) && (
          <button className="btn h-6 text-xs px-2" onClick={() => setMuted(r.item.raw ?? text, !f.muted)} title={t("messages.muteHelp")}>
            {f.muted ? <Bell size={12} /> : <BellOff size={12} />} {t(f.muted ? "messages.unmute" : "messages.mute")}
          </button>
        )}
      </div>
    </div>
  );
}

/** Current problems: recent or still-repeating warnings and errors, and the link, GPS and battery as they are now. */
export function ActiveNow({ rows, silences, onPick }: { rows: LogRow[]; silences: Silence[]; onPick: (r: LogRow) => void }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);
  // Primitive selectors: telemetry ticks do not re-render this.
  const linkLost = useApp((s) => s.connected && s.vehicleLost);
  const gpsFix = useApp((s) => (s.vehicleSeen && s.t ? s.t.gps_fix : null));
  const gpsSats = useApp((s) => (s.t ? s.t.gps_sats : 0));
  const limits = useAlerts();
  // The battery alert is logged once, but the battery stays low.
  const battery = useApp((s) => {
    const b = s.connected && s.vehicleSeen && !s.vehicleLost && s.t ? batteryAlert(s.t, limits) : null;
    return b && `${b.level}:${alertText(b)}`;
  });
  const batterySysid = useApp((s) => (battery ? (s.t?.sysid ?? null) : null));
  // Vehicles armed now: their "PreArm: ..." refusals are over. A string, so telemetry ticks don't re-render.
  const armedKey = useFleet((f) => f.vehicles.filter((v) => v.armed).map((v) => v.sysid).join(","));
  const activeArmed = useApp((s) => (s.t?.armed ? s.t.sysid : null));
  const armed = useMemo(() => new Set([...armedKey.split(",").filter(Boolean).map(Number), ...(activeArmed !== null ? [activeArmed] : [])]), [armedKey, activeArmed]);
  // The card above says the active vehicle's lost link live.
  const linkShown = useFleet((f) => (linkLost ? (f.vehicles.find((v) => v.active)?.sysid ?? null) : null));
  // The other vehicles that are lost: their message stays for as long as they are.
  const lostKey = useFleet((f) => f.vehicles.filter((v) => v.health === "lost" && !v.active).map((v) => v.sysid).join(","));
  const lost = useMemo(() => new Set(lostKey.split(",").filter(Boolean).map(Number)), [lostKey]);
  const active = activeRows(rows, now, armed, linkShown, batterySysid, lost).slice(0, 8);
  // The log keeps a limited number of messages: a card stands in for one that is gone.
  const lostUnlisted = [...lost].filter((id) => !active.some((r) => r.item.linkLoss === "now" && r.item.sysid === id));
  const noGps = gpsFix !== null && gpsFix < 3;
  // Opens and silences like the logged alert it stands in for.
  const batteryCard = () => {
    const crit = battery!.startsWith("crit");
    const text = battery!.slice(battery!.indexOf(":") + 1);
    const logged = rows.find((r) => r.item.battery && r.item.sysid === batterySysid);
    const at = Date.now();
    const sil = findSilence(text, batterySysid, at, silences);
    return (
      <button className={`text-start ${sil ? "opacity-60" : ""}`} onClick={() => logged && onPick(logged)} onContextMenu={(e) => openSilenceMenu(e, { text, sysid: batterySysid, severity: crit ? 1 : 4, autopilot: false })} title={t("silence.rightClick")}>
        {activeCard(crit ? "critical" : "warning", text, "", batterySysid, sil ? silencedTag(t, sil, at) : null)}
      </button>
    );
  };
  return (
    <div className={`${isPhone ? "w-44" : "w-60"} shrink-0 border-e border-line/60 overflow-y-auto px-2 py-1.5 flex flex-col gap-1.5`}>
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim px-0.5">{t("messages.activeNow")}</div>
      {linkLost && activeCard("critical", t("messages.live.linkLost"), t("messages.live.linkLostHelp"))}
      {lostUnlisted.map((id) => (
        <Fragment key={id}>{activeCard("warning", t("messages.live.linkLost"), t("messages.live.linkLostHelp"), id)}</Fragment>
      ))}
      {noGps && activeCard("warning", t("messages.live.noGps"), t("messages.live.noGpsHelp", { sats: gpsSats }))}
      {battery && batteryCard()}
      {active.map((r) => {
        // Wall clock here: the parent re-renders every second while anything is silenced.
        const at = Date.now();
        const sil = findSilence(r.item.raw ?? r.item.text, r.item.sysid, at, silences);
        return (
          <button key={r.key} className={`text-start ${sil ? "opacity-60" : ""}`} onClick={() => onPick(r)} onContextMenu={(e) => openSilenceMenu(e, target(r.item))} title={t("silence.rightClick")}>
            {activeCard(
              levelOf(r.item.severity),
              r.item.text,
              r.count > 1 && r.every !== null ? t("messages.activeRepeat", { count: r.count, s: fmtEvery(r.every) }) : fmtClock(r.last),
              r.item.sysid,
              sil ? silencedTag(t, sil, at) : null,
            )}
          </button>
        );
      })}
      {!linkLost && !noGps && !battery && !lostUnlisted.length && active.length === 0 && <div className="text-[11px] text-dim px-0.5">{t("messages.allClear")}</div>}
    </div>
  );
}

function activeCard(level: Level, title: string, sub: string, sysid: number | null = null, tag: React.ReactNode = null) {
  const box = level === "critical" ? "bg-bad/10 border-bad/45" : level === "warning" ? "bg-warn/8 border-warn/35" : "bg-raised border-line";
  return (
    <div className={`rounded-md border px-2 py-1.5 text-xs ${box}`}>
      <div className="flex items-start gap-1.5 font-semibold">
        <span className="mt-px">{levelIcon(level, 12)}</span>
        <span className="line-clamp-2 break-words">{title}</span>
      </div>
      <div className="text-[10.5px] text-muted mt-0.5 ps-[18px] flex items-center gap-1.5 min-w-0">
        <span className="truncate">
          {[sysid !== null && vehicleName(sysid), sub].filter(Boolean).join(" · ")}
        </span>
        {tag && <span className="ms-auto shrink-0">{tag}</span>}
      </div>
    </div>
  );
}

/** Drag the top edge to resize the open log; double-click resets it. */
function ResizeHandle() {
  const { t } = useTranslation();
  const setSettings = useApp((s) => s.setSettings);
  const [active, setActive] = useState(false);
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    setActive(true);
    const el = (e.currentTarget as HTMLElement).parentElement!;
    const parentH = (el.offsetParent as HTMLElement | null)?.clientHeight ?? window.innerHeight;
    const startY = e.clientY;
    const startH = el.offsetHeight;
    const move = (ev: PointerEvent) => {
      const h = Math.round(Math.max(LOG_MIN_H, Math.min(parentH * 0.7, startH + startY - ev.clientY)));
      setSettings({ logH: h });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.cursor = "";
      setActive(false);
    };
    document.body.style.cursor = "row-resize";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div
      className="resize-edge top-[-6px]"
      data-axis="y"
      data-active={active ? "" : undefined}
      title={t("messages.resize")}
      onPointerDown={onDown}
      onDoubleClick={() => setSettings({ logH: 132 })}
    >
      <ResizeGrip />
    </div>
  );
}
