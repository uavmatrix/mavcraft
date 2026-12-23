// Connections drawer → Telemetry rates (Mission Planner's per-group rates).
import { useTranslation } from "react-i18next";
import { ResetSection } from "../ResetSection";
import { Row, SectionTitle } from "../ParamControls";
import { NumField } from "./NumField";
import { RATE_GROUPS, RATES_AUTO, RATES_LORA, RATES_LOW, estimateBytes, useStreamRates, type RateMode } from "../../lib/streamRates";

export function StreamRatesSection() {
  const { t } = useTranslation();
  const r = useStreamRates();
  const shown = r.mode === "auto" ? RATES_AUTO : r;
  return (
    <>
      <SectionTitle doc="rates">{t("rates.title")}</SectionTitle>
      <Row label={t("rates.mode")} help={t(`rates.modeHelp.${r.mode}`)}>
        <div className="seg">
          {(["auto", "custom", "vehicle"] as RateMode[]).map((m) => (
            <button key={m} data-on={r.mode === m} onClick={() => r.set({ mode: m })}>
              {t(`rates.modes.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      {r.mode === "custom" && (
        <>
          {RATE_GROUPS.map((g) => (
            <Row key={g} label={t(`rates.groups.${g}`)}>
              <NumField value={r[g]} digits={1} step={1} max={50} unit="Hz" onCommit={(v) => r.set({ [g]: v })} />
            </Row>
          ))}
          <div className="flex gap-2 px-3 py-2">
            <button className="btn flex-1" onClick={() => r.set(RATES_LOW)}>
              {t("rates.lowBandwidth")}
            </button>
            <button className="btn flex-1" title={t("rates.loraHint")} onClick={() => r.set(RATES_LORA)}>
              {t("rates.lora")}
            </button>
            <button className="btn flex-1" onClick={() => r.set({ ...RATES_AUTO, mode: "custom" })}>
              {t("rates.fromAuto")}
            </button>
          </div>
        </>
      )}
      {r.mode !== "vehicle" && <p className="px-3 pt-1 text-[10.5px] text-dim">{t("rates.estimate", { kb: (estimateBytes(shown) / 1000).toFixed(1) })}</p>}
      <p className="px-3 pb-2 text-[10.5px] text-dim">{t("rates.fleetNote")}</p>
      <ResetSection prefs={useStreamRates} />
    </>
  );
}
