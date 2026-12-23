// Alerts drawer: voice, what is announced, and the warning thresholds the
// HUD, top bar and alerts share (Mission Planner's speech and warning options).
import { useEffect, useState } from "react";
import { Fold } from "../Fold";
import { useTranslation } from "react-i18next";
import { ResetSection } from "../ResetSection";
import { Play } from "lucide-react";
import { Row } from "../ParamControls";
import { MessagesSection } from "./MessagesSection";
import { WarnRulesSection } from "./WarnRulesSection";
import { useAlerts, type AlertPrefs } from "../../lib/alerts";
import { beep, onVoicesChanged, speakLang, speechAvailable, testVoices, voices } from "../../lib/speech";
import { goView } from "../../lib/calCancel";

/** The voice-list value that means Ava (no system voice has this name). */
const AVA = "\u0000ava:";
/** A language's name in itself ("da" -> "Dansk"). */
function langName(code: string): string {
  try {
    const n = new Intl.DisplayNames([code], { type: "language" }).of(code) ?? code;
    return n.charAt(0).toLocaleUpperCase(code) + n.slice(1);
  } catch {
    return code;
  }
}

/** "Microsoft Zira - English (United States)" -> "Microsoft Zira". */
const shortVoice = (name: string) => name.split(" - ")[0];
import { loadBuiltin, loadedPacks, onPacksChanged } from "../../lib/voice/clips";
import { fromDisplay, toDisplay, unitOf, useUnits } from "../../lib/units";
import { isolate } from "../../lib/bidi";

type BoolKey = { [K in keyof AlertPrefs]: AlertPrefs[K] extends boolean ? K : never }[keyof AlertPrefs];

function Toggle({ k }: { k: BoolKey }) {
  const { t } = useTranslation();
  const on = useAlerts((a) => a[k]);
  const set = useAlerts((a) => a.set);
  return (
    <div className="seg">
      <button data-on={on} onClick={() => set({ [k]: true })}>
        {t("common.on")}
      </button>
      <button data-on={!on} onClick={() => set({ [k]: false })}>
        {t("common.off")}
      </button>
    </div>
  );
}

/** A number that commits on Enter or blur; empty or invalid snaps back. */
export function NumField({ value, onCommit, unit, step = 1, min = 0, max, digits = 1 }: { value: number; onCommit: (v: number) => void; unit?: string; step?: number; min?: number; max?: number; digits?: number }) {
  const shown = String(+value.toFixed(digits));
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const v = Number(text);
    // Unchanged text commits nothing: the box shows a rounded value (394 ft
    // for 120 m), and committing that back would move the setting a little.
    if (text === shown || text.trim() === "" || !isFinite(v)) return setText(shown);
    const c = Math.max(min, max !== undefined ? Math.min(max, v) : v);
    if (c !== value) onCommit(c);
    else setText(shown);
  };
  return (
    <>
      <input
        className="input w-16 num text-end"
        type="number"
        step={step}
        min={min}
        max={max}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      {unit !== undefined && <span className="text-xs text-dim w-9">{unit}</span>}
    </>
  );
}

export function AlertsDrawer() {
  const { t } = useTranslation();
  const a = useAlerts();
  const u = useUnits();
  const [, bump] = useState(0);
  useEffect(() => onVoicesChanged(() => bump((n) => n + 1)), []);
  useEffect(() => {
    void loadBuiltin();
    return onPacksChanged(() => bump((n) => n + 1));
  }, []);
  const avas = [...new Set(loadedPacks().map((p) => p.index.lang))].sort((x, y) => langName(x).localeCompare(langName(y)));
  const vs = voices();
  const canSpeak = speechAvailable();
  const altU = unitOf("alt", u);
  const distU = unitOf("dist", u);
  return (
    <div>
      <MessagesSection />
      <Fold id="voice" title={t("alerts.voice")} summary={`${t("alerts.speech")}: ${t(a.speech ? "common.on" : "common.off")}`}>
      {!canSpeak && <p className="px-3 pb-1 text-[10.5px] text-warn">{t("alerts.speechMissing")}</p>}
      <Row label={t("alerts.speech")}>
        <Toggle k="speech" />
      </Row>
      <div data-reveal="natural-voice">
        <Row label={t("alerts.voiceName")}>
          <select
            className="input w-44"
            data-testid="voice-pick"
            value={a.natural && avas.length ? `${AVA}${speakLang()}` : a.voice}
            onChange={(e) => {
              const v = e.target.value;
              if (v.startsWith(AVA)) a.set({ natural: true, voiceLang: v.slice(AVA.length) });
              else a.set({ natural: false, voice: v });
            }}
          >
            {avas.length > 0 && (
              <optgroup label={t("alerts.voiceGroupRecorded")}>
                {avas.map((l) => (
                  <option key={l} value={`${AVA}${l}`}>
                    Ava · {langName(l)}
                  </option>
                ))}
              </optgroup>
            )}
            {canSpeak && (
              <optgroup label={t("alerts.voiceGroupSystem")}>
                <option value="">{t("alerts.systemVoice")}</option>
                {vs.map((v) => (
                  <option key={v.name} value={v.name}>
                    {v.name} ({v.lang})
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </Row>
      </div>
      <p className="px-3 pb-1 -mt-1 text-[10.5px] text-dim">
        <button className="text-primary hover:underline" onClick={() => void goView("plugins")}>
          {t("alerts.getInPlugins")}
        </button>
      </p>
      {a.natural && avas.length > 0 && canSpeak && (
        <Row label={t("alerts.fallbackVoice")} help={t("alerts.fallbackVoiceHelp")}>
          <select className="input w-44" data-testid="voice-fallback" value={a.voice} onChange={(e) => a.set({ voice: e.target.value })}>
            <option value="">{t("alerts.systemVoice")}</option>
            {vs.map((v) => (
              <option key={v.name} value={v.name}>
                {v.name} ({v.lang})
              </option>
            ))}
          </select>
        </Row>
      )}
      {a.natural && avas.length > 0 && (
        <Row label={t("alerts.onlineVoice")} help={t("alerts.onlineVoiceHelp")}>
          <Toggle k="onlineVoice" />
        </Row>
      )}
      <Row label={t("alerts.volume")}>
        <input type="range" className="w-32 accent-(--primary)" min={0} max={1} step={0.05} value={a.volume} onChange={(e) => a.set({ volume: Number(e.target.value) })} />
        <span className="num text-xs text-muted w-9 text-end">{Math.round(a.volume * 100)}%</span>
      </Row>
      <Row label={t("alerts.rate")}>
        <input type="range" className="w-32 accent-(--primary)" min={0.6} max={1.8} step={0.05} value={a.rate} onChange={(e) => a.set({ rate: Number(e.target.value) })} />
        <span className="num text-xs text-muted w-9 text-end">{a.rate.toFixed(2)}×</span>
      </Row>
      <Row label={t("alerts.beep")} help={t("alerts.beepHelp")}>
        <Toggle k="beep" />
      </Row>
      <div className="px-3 py-2">
        <button
          className="btn w-full"
          onClick={() => {
            beep("warn");
            void testVoices();
          }}
        >
          <Play size={13} />{" "}
          {a.natural && avas.length > 0 && canSpeak
            ? t("alerts.testBoth", { voice: shortVoice(a.voice) || t("alerts.systemVoice") })
            : t("alerts.test")}
        </button>
      </div>

      <ResetSection prefs={useAlerts} keys={["speech", "natural", "voiceLang", "onlineVoice", "volume", "rate", "voice", "beep"]} />
      </Fold>
      <Fold id="announce" title={t("alerts.announce")} summary={t("fold.on", { count: (["sayMode", "sayArm", "sayWaypoint", "sayBattery", "sayLink", "sayGps", "sayCritical", "sayTraffic"] as const).filter((k) => a[k]).length })}>
      {(["sayMode", "sayArm", "sayWaypoint", "sayBattery", "sayLink", "sayGps", "sayCritical", "sayTraffic"] as const).map((k) => (
        <Row key={k} label={t(`alerts.${k}`)} help={k === "sayBattery" ? t("alerts.sayBatteryHelp") : undefined}>
          <Toggle k={k} />
        </Row>
      ))}
      {a.sayCritical && (
        <Row label={t("alerts.statusSeverity")} help={t("alerts.statusSeverityHelp")}>
          <select className="input w-32" value={a.statusSeverity} onChange={(e) => a.set({ statusSeverity: Number(e.target.value) })}>
            {[2, 3, 4, 5, 6].map((v) => (
              <option key={v} value={v}>
                {t(`alerts.severity.${v}`)}
              </option>
            ))}
          </select>
        </Row>
      )}
      <Row label={t("alerts.altCallout")} help={t("alerts.altCalloutHelp", { unit: altU })}>
        <span className="text-xs text-dim">{t("alerts.every")}</span>
        <NumField value={a.altCallout} digits={0} step={5} unit={altU} onCommit={(v) => a.set({ altCallout: Math.round(v) })} />
      </Row>
      <Row label={t("alerts.readoutEvery")} help={t("alerts.readoutHelp")}>
        <span className="text-xs text-dim">{t("alerts.every")}</span>
        <NumField value={a.readoutEvery} digits={0} step={10} unit={t("alerts.seconds")} onCommit={(v) => a.set({ readoutEvery: Math.round(v) })} />
      </Row>

      <ResetSection prefs={useAlerts} keys={["sayMode", "sayArm", "sayWaypoint", "sayBattery", "sayLink", "sayGps", "sayCritical", "sayTraffic", "statusSeverity", "altCallout", "readoutEvery"]} />
      </Fold>
      <Fold id="thresholds" title={t("alerts.thresholds")} summary={isolate(`${a.battLowPct} % · ${a.battCritPct} %`)}>
      <p className="px-3 pb-1 text-[10.5px] text-dim">{t("alerts.thresholdsHelp")}</p>
      <Row label={t("alerts.battLowPct")}>
        <NumField value={a.battLowPct} digits={0} max={100} unit="%" onCommit={(v) => a.set({ battLowPct: v })} />
      </Row>
      <Row label={t("alerts.battCritPct")}>
        <NumField value={a.battCritPct} digits={0} max={100} unit="%" onCommit={(v) => a.set({ battCritPct: v })} />
      </Row>
      <Row label={t("alerts.battLowV")}>
        <NumField value={a.battLowV} step={0.1} digits={2} unit="V" onCommit={(v) => a.set({ battLowV: v })} />
      </Row>
      <Row label={t("alerts.battCritV")} help={t("alerts.battVHelp")}>
        <NumField value={a.battCritV} step={0.1} digits={2} unit="V" onCommit={(v) => a.set({ battCritV: v })} />
      </Row>
      <Row label={t("alerts.cellSpreadV")} help={t("alerts.cellSpreadHelp")}>
        <NumField value={a.cellSpreadV} step={0.05} digits={2} unit="V" onCommit={(v) => a.set({ cellSpreadV: v })} />
      </Row>
      <Row label={t("alerts.rssiLow")}>
        <NumField value={a.rssiLow} digits={0} max={100} unit="%" onCommit={(v) => a.set({ rssiLow: v })} />
      </Row>
      <Row label={t("alerts.linkLossPct")}>
        <NumField value={a.linkLossPct} digits={0} max={100} unit="%" onCommit={(v) => a.set({ linkLossPct: v })} />
      </Row>
      <Row label={t("alerts.altMax")}>
        <NumField value={toDisplay("alt", a.altMax, u)} digits={0} step={10} unit={altU} onCommit={(v) => a.set({ altMax: fromDisplay("alt", v, u) })} />
      </Row>
      <Row label={t("alerts.distMax")} help={t("alerts.limitHelp")}>
        <NumField value={toDisplay("dist", a.distMax, u)} digits={0} step={50} unit={distU} onCommit={(v) => a.set({ distMax: fromDisplay("dist", v, u) })} />
      </Row>
      <ResetSection prefs={useAlerts} keys={["battLowPct", "battCritPct", "battLowV", "battCritV", "cellSpreadV", "rssiLow", "linkLossPct", "altMax", "distMax"]} />
      </Fold>
      <WarnRulesSection />
    </div>
  );
}
