// Messages settings: pop-ups (what, where, how big, how long) and the panel
// (grouping repeats, Active now, muted texts). Sound and speech are the
// Voice and Announce sections of the same drawer.
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "../ResetSection";
import { Fold } from "../Fold";
import { Row } from "../ParamControls";
import { levelRange } from "../LevelRange";
import { setMuted, useMessagePrefs, type PopupFrom, type TextSize, type ToastPos } from "../../lib/messageLog";
import { useApp } from "../../lib/store";
import { vehicleName } from "../../lib/fleet";
import { leftText, unsilence, unsilenceAll, useSilences } from "../../lib/silence";
import { isolate } from "../../lib/bidi";

const POSITIONS: ToastPos[] = ["top-left", "top", "top-right", "bottom-left", "bottom", "bottom-right"];
const SIZES: TextSize[] = ["s", "m", "l", "xl"];
const LEVELS: PopupFrom[] = ["info", "warning", "critical"];
const DURATIONS = [2, 4, 7, 10, 15, 30, 0];

function seg<T extends string | boolean>(value: T, options: T[], label: (v: T) => string, set: (v: T) => void) {
  return (
    <div className="seg">
      {options.map((o) => (
        <button key={String(o)} data-on={value === o} onClick={() => set(o)}>
          {label(o)}
        </button>
      ))}
    </div>
  );
}

function durationSelect(value: number, set: (v: number) => void, never: string) {
  return (
    <select className="input w-36" value={value} onChange={(e) => set(Number(e.target.value))}>
      {DURATIONS.map((d) => (
        <option key={d} value={d}>
          {d === 0 ? never : isolate(`${d} s`)}
        </option>
      ))}
    </select>
  );
}

export function MessagesSection() {
  const { t } = useTranslation();
  const p = useMessagePrefs();
  const level = (v: PopupFrom) => t(`messages.settingsPane.from.${v}`);
  const { list: silences, now } = useSilences();
  return (
    <div>
      <Fold id="popups" defaultOpen title={t("messages.settingsPane.popups")} summary={`${t(`messages.settingsPane.pos.${p.position}`)} · ${level(p.popupFrom)}`}>
      <Row label={t("messages.settingsPane.position")}>
        <div className="grid grid-cols-3 gap-[3px] p-1 rounded-md border border-line" role="radiogroup" aria-label={t("messages.settingsPane.position")}>
          {POSITIONS.map((pos) => (
            <button
              key={pos}
              role="radio"
              aria-checked={p.position === pos}
              title={t(`messages.settingsPane.pos.${pos}`)}
              className={`w-6 h-3.5 rounded-sm ${p.position === pos ? "bg-primary" : "bg-raised hover:bg-line"}`}
              onClick={() => p.set({ position: pos })}
            />
          ))}
        </div>
        <span className="text-xs text-muted w-24 text-end">{t(`messages.settingsPane.pos.${p.position}`)}</span>
      </Row>
      <Row label={t("messages.settingsPane.textSize")} help={t("messages.settingsPane.textSizeHelp")}>
        {seg(p.textSize, SIZES, (v) => v.toUpperCase(), (v) => p.set({ textSize: v }))}
      </Row>
      <WideRow label={t("messages.settingsPane.popupFrom")} help={t("messages.settingsPane.popupFromHelp")}>
        {levelRange<PopupFrom>(p.popupFrom, LEVELS, level, (v) => p.set({ popupFrom: v }), { off: "off", ariaLabel: t("messages.settingsPane.popupFrom") })}
      </WideRow>
      <WideRow label={t("messages.settingsPane.autopilotFrom")} help={t("messages.settingsPane.autopilotFromHelp")}>
        {levelRange<PopupFrom>(p.autopilotPopupFrom, LEVELS, level, (v) => p.set({ autopilotPopupFrom: v }), { off: "off", ariaLabel: t("messages.settingsPane.autopilotFrom") })}
      </WideRow>
      <Row label={t("messages.settingsPane.infoFor")}>{durationSelect(p.infoSec, (v) => p.set({ infoSec: v }), t("messages.settingsPane.untilClosed"))}</Row>
      <Row label={t("messages.settingsPane.warnFor")}>{durationSelect(p.warnSec, (v) => p.set({ warnSec: v }), t("messages.settingsPane.untilClosed"))}</Row>
      <Row label={t("messages.settingsPane.critFor")}>{durationSelect(p.critSec, (v) => p.set({ critSec: v }), t("messages.settingsPane.untilClosed"))}</Row>
      <div className="px-3 py-2">
        <button className="btn w-full" onClick={() => useApp.getState().toast("error", t("messages.settingsPane.testText"), { source: "app" })}>
          {t("messages.settingsPane.test")}
        </button>
      </div>

      <ResetSection prefs={useMessagePrefs} keys={["position", "textSize", "popupFrom", "autopilotPopupFrom", "infoSec", "warnSec", "critSec"]} />
      </Fold>
      <Fold id="panel" title={t("messages.settingsPane.panel")} summary={`${t("messages.settingsPane.group")}: ${t(p.groupRepeats ? "common.on" : "common.off")}`}>
      <Row label={t("messages.settingsPane.group")} help={t("messages.settingsPane.groupHelp")}>
        {seg(p.groupRepeats, [true, false], (v) => t(v ? "common.on" : "common.off"), (v) => p.set({ groupRepeats: v }))}
      </Row>
      {p.groupRepeats && (
        <Row label={t("messages.settingsPane.groupWindow")}>
          <select className="input w-36" value={p.groupWindowSec} onChange={(e) => p.set({ groupWindowSec: Number(e.target.value) })}>
            {[30, 60, 120, 300, 900, 3600].map((s) => (
              <option key={s} value={s}>
                {s < 60 ? isolate(`${s} s`) : isolate(`${s / 60} min`)}
              </option>
            ))}
          </select>
        </Row>
      )}
      <Row label={t("messages.settingsPane.active")} help={t("messages.settingsPane.activeHelp")}>
        {seg(p.showActive, [true, false], (v) => t(v ? "common.on" : "common.off"), (v) => p.set({ showActive: v }))}
      </Row>
      <ResetSection prefs={useMessagePrefs} keys={["groupRepeats", "groupWindowSec", "showActive"]} />
      </Fold>
      <Fold id="silenced" title={t("silence.title")} summary={t("fold.silenced", { count: silences.length })}>
      {silences.length === 0 && <p className="px-3 pb-2 text-[10.5px] text-dim">{t("silence.none")}</p>}
      {silences.map((x) => (
        <Row
          key={`${x.sysid ?? "*"}|${x.text}`}
          label={x.text}
          help={`${x.sysid !== null ? vehicleName(x.sysid) : t("silence.allVehicles")} · ${x.flight ? t("silence.untilDisarmed") : t("silence.left", { left: leftText(x.until - now) })}`}
        >
          <button className="btn h-6 text-xs px-2" onClick={() => unsilence(x)}>
            {t("silence.unsilence")}
          </button>
        </Row>
      ))}
      {silences.length > 1 && (
        <div className="px-3 pb-2">
          <button className="btn btn-ghost w-full text-muted" onClick={unsilenceAll}>
            {t("silence.unsilenceAll")}
          </button>
        </div>
      )}
      </Fold>
      <Fold id="muted" title={t("messages.settingsPane.muted")} summary={t("fold.muted", { count: p.muted.length })}>
      {p.muted.length === 0 && <p className="px-3 pb-2 text-[10.5px] text-dim">{t("messages.settingsPane.mutedNone")}</p>}
      {p.muted.map((m) => (
        <Row key={m} label={m}>
          <button className="btn h-6 text-xs px-2" onClick={() => setMuted(m, false)}>
            {t("messages.unmute")}
          </button>
        </Row>
      ))}
      </Fold>
    </div>
  );
}

/**
 * A settings row whose control can be wider than the room beside its label
 * (the level pickers in Russian, German...): it then moves under the label,
 * right-aligned, instead of running out of the drawer.
 */
function WideRow({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <div className="px-3 py-1.5 border-b border-line/60">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="text-sm">{label}</span>
        <div className="ms-auto flex min-w-0 justify-end">{children}</div>
      </div>
      {help && <em className="block mt-0.5 not-italic text-[10.5px] text-dim">{help}</em>}
    </div>
  );
}
