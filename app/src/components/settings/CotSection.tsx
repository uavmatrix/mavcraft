// Connections drawer → Cursor-on-Target: every vehicle on the TAK map
// (ATAK, WinTAK, iTAK) over UDP, multicast or to one address.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "../ResetSection";
import { Row, SectionTitle } from "../ParamControls";
import { errorText } from "../../lib/actions";
import { applyCot, cotStatus, type CotStatus } from "../../lib/groundStation";
import { useApp, type Settings as AppSettings } from "../../lib/store";

const AFFILIATIONS = ["f", "n", "u"] as const;

export function CotSection() {
  const { t } = useTranslation();
  const settings = useApp((s) => s.settings);
  const [target, setTarget] = useState(settings.cotTarget);
  const [callsign, setCallsign] = useState(settings.cotCallsign);
  const [status, setStatus] = useState<CotStatus | null>(null);
  const on = settings.cotOut;
  // Follow the setting when it changes elsewhere (⌘K palette, the assistant,
  // another window, a settings import), not only when typed here.
  useEffect(() => setTarget(settings.cotTarget), [settings.cotTarget]);
  useEffect(() => setCallsign(settings.cotCallsign), [settings.cotCallsign]);

  const apply = () => {
    const s = useApp.getState();
    applyCot().catch((e) => {
      s.setSettings({ cotOut: false });
      s.toast("error", t("cot.error", { error: errorText(e) }));
    });
  };
  const set = (p: Partial<AppSettings>) => {
    useApp.getState().setSettings(p);
    apply();
  };

  useEffect(() => {
    if (!on) return setStatus(null);
    const poll = () => void cotStatus().then(setStatus, () => setStatus(null));
    poll();
    const id = setInterval(poll, 2000);
    return () => clearInterval(id);
  }, [on]);

  const commitTarget = () => {
    const v = target.trim();
    setTarget(v || settings.cotTarget);
    if (v && v !== settings.cotTarget) set({ cotTarget: v });
  };
  const commitCallsign = () => {
    const v = callsign.trim();
    setCallsign(v || settings.cotCallsign);
    if (v && v !== settings.cotCallsign) set({ cotCallsign: v });
  };

  return (
    <>
      <SectionTitle doc="cot">{t("cot.title")}</SectionTitle>
      <Row label={t("cot.enable")} help={t("cot.help")}>
        <div className="seg">
          <button data-on={on} onClick={() => set({ cotOut: true })}>
            {t("common.on")}
          </button>
          <button data-on={!on} onClick={() => set({ cotOut: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      <Row label={t("cot.target")} help={t("cot.targetHelp")}>
        <input
          className="input w-40 num"
          value={target}
          aria-label={t("cot.target")}
          onChange={(e) => setTarget(e.target.value)}
          onBlur={commitTarget}
          onKeyDown={(e) => e.key === "Enter" && commitTarget()}
        />
      </Row>
      <Row label={t("cot.callsign")} help={t("cot.callsignHelp", { name: `${settings.cotCallsign}-1` })}>
        <input
          className="input w-28"
          value={callsign}
          maxLength={24}
          aria-label={t("cot.callsign")}
          onChange={(e) => setCallsign(e.target.value)}
          onBlur={commitCallsign}
          onKeyDown={(e) => e.key === "Enter" && commitCallsign()}
        />
      </Row>
      <Row label={t("cot.affiliation")}>
        <div className="seg">
          {AFFILIATIONS.map((a) => (
            <button key={a} data-on={settings.cotAffiliation === a} onClick={() => set({ cotAffiliation: a })}>
              {t(`cot.aff.${a}`)}
            </button>
          ))}
        </div>
      </Row>
      <ResetSection app={["cotOut", "cotTarget", "cotCallsign", "cotAffiliation"]} after={apply} />
      {on && status && (
        <p className={`px-3 py-1.5 text-[10.5px] border-b border-line/60 ${status.error ? "text-bad" : "text-dim"}`}>
          {status.error
            ? t("cot.sendError", { error: status.error })
            : t("cot.status", { count: status.vehicles, target: status.target, sent: status.sent })}
        </p>
      )}
    </>
  );
}
