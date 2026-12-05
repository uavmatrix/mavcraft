// Battery monitor: sensor type, power module presets, capacity, and voltage /
// current calibration against a meter. ArduPilot BATTn_*, PX4 BAT1_*.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { BATT_MONITORS, battPrefix, isAnalogMonitor, POWER_MODULES } from "../../../lib/hardware";
import { useApp, useVehicle } from "../../../lib/store";
import { ParamNumber, ParamSelect, Row, SectionTitle, useParam } from "../../../components/ParamControls";
import { Lead } from "../common";
import { MetaParam, usePx4MetaLoaded } from "../px4/MetaParam";
import { CalibrateRow, fmt, Notice, Stat, StatStrip, namedOptions } from "./common";

function useLiveBattery(n: number) {
  const v = useVehicle((t) => (n === 2 ? t.battery2_voltage : t.battery_voltage), NaN);
  const a = useVehicle((t) => (n === 2 ? t.battery2_current : t.battery_current), NaN);
  const pct = useVehicle((t) => (n === 2 ? t.battery2_remaining : t.battery_remaining), -1);
  return { v, a, pct };
}

function LiveBattery({ n }: { n: number }) {
  const { t } = useTranslation();
  const { v, a, pct } = useLiveBattery(n);
  return (
    <StatStrip>
      <Stat label={t("hardware.battery.voltage")}>{fmt(v, 2)} V</Stat>
      <Stat label={t("hardware.battery.current")}>{a < 0 ? "–" : fmt(a, 1)} A</Stat>
      <Stat label={t("hardware.battery.remaining")}>{pct < 0 ? "–" : `${pct} %`}</Stat>
    </StatStrip>
  );
}

export function BatteryPage() {
  const fw = useApp((s) => s.t?.firmware);
  return fw === "px4" ? <Px4BatteryPage /> : <ApBatteryPage />;
}

function ApBatteryPage() {
  const { t } = useTranslation();
  const hasSecond = useApp((s) => s.params.BATT2_MONITOR !== undefined);
  const [n, setN] = useState(1);
  const pre = battPrefix(n);
  const monitor = useParam(`${pre}_MONITOR`);
  const mult = useParam(`${pre}_VOLT_MULT`);
  const apv = useParam(`${pre}_AMP_PERVLT`);
  const armed = useVehicle((v) => v.armed, false);
  const { v, a } = useLiveBattery(n);
  const analog = isAnalogMonitor(monitor);
  const preset = POWER_MODULES.find((p) => Math.abs(p.voltMult - (mult ?? 0)) < 1e-3 && Math.abs(p.ampPerVolt - (apv ?? 0)) < 1e-3)?.id ?? "";

  const applyPreset = (id: string) => {
    const p = POWER_MODULES.find((m) => m.id === id);
    if (!p) return;
    void run(
      core.setParams([
        [`${pre}_MONITOR`, 4],
        [`${pre}_VOLT_MULT`, p.voltMult],
        [`${pre}_AMP_PERVLT`, p.ampPerVolt],
      ]),
      "hardware.battery.presetApplied",
      { name: p.name },
    );
  };

  return (
    <div>
      <SectionTitle>{t("setup.pages.battery")}</SectionTitle>
      <Lead>{t("hardware.battery.lead")}</Lead>
      {hasSecond && (
        <div className="px-3 pb-2">
          <div className="seg">
            {[1, 2].map((i) => (
              <button key={i} data-on={n === i} onClick={() => setN(i)}>
                {t("hardware.battery.monitorN", { n: i })}
              </button>
            ))}
          </div>
        </div>
      )}
      {monitor !== undefined && monitor > 0 && n <= 2 && <LiveBattery n={n} />}
      <ParamSelect name={`${pre}_MONITOR`} label={t("hardware.battery.monitor")} help={t("setup.rebootNeeded")} options={namedOptions(BATT_MONITORS)} />
      {monitor === 0 && <Notice>{t("hardware.battery.disabled")}</Notice>}
      <ParamNumber name={`${pre}_CAPACITY`} label={t("hardware.battery.capacity")} unit="mAh" step={100} min={0} max={1000000} />

      {analog && (
        <>
          <SectionTitle>{t("hardware.battery.sensor")}</SectionTitle>
          <Row label={t("hardware.battery.preset")} help={t("hardware.battery.presetHelp")}>
            <select className="input pr-6 max-w-[300px]" value={preset} disabled={armed} onChange={(e) => applyPreset(e.target.value)}>
              <option value="">{t("hardware.battery.custom")}</option>
              {POWER_MODULES.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Row>
          <ParamNumber name={`${pre}_VOLT_PIN`} label={t("hardware.battery.voltPin")} help={t("setup.rebootNeeded")} min={-1} max={255} />
          {monitor !== 3 && <ParamNumber name={`${pre}_CURR_PIN`} label={t("hardware.battery.currPin")} help={t("setup.rebootNeeded")} min={-1} max={255} />}
          <ParamNumber name={`${pre}_VOLT_MULT`} label={t("hardware.battery.voltMult")} step={0.01} min={0} max={1000} />
          {monitor !== 3 && <ParamNumber name={`${pre}_AMP_PERVLT`} label={t("hardware.battery.ampPerVolt")} unit="A/V" step={0.1} min={0} max={10000} />}
          {monitor !== 3 && <ParamNumber name={`${pre}_AMP_OFFSET`} label={t("hardware.battery.ampOffset")} unit="V" step={0.01} min={-1} max={1} />}

          <SectionTitle>{t("hardware.battery.calibrate")}</SectionTitle>
          <Lead>{t("hardware.battery.calLead")}</Lead>
          <CalibrateRow param={`${pre}_VOLT_MULT`} label={t("hardware.battery.measuredVoltage")} reported={v} unit="V" minReading={1} />
          {monitor !== 3 && <CalibrateRow param={`${pre}_AMP_PERVLT`} label={t("hardware.battery.measuredCurrent")} reported={a} unit="A" minReading={0.5} />}
        </>
      )}
    </div>
  );
}

function Px4BatteryPage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  const source = useParam("BAT1_SOURCE");
  const { v, a } = useLiveBattery(1);
  return (
    <div>
      <SectionTitle>{t("setup.pages.battery")}</SectionTitle>
      <Lead>{t("hardware.battery.lead")}</Lead>
      <LiveBattery n={1} />
      <MetaParam name="BAT1_SOURCE" label={t("hardware.battery.px4Source")} />
      <MetaParam name="BAT1_N_CELLS" label={t("hardware.battery.cells")} />
      <MetaParam name="BAT1_V_CHARGED" label={t("hardware.battery.vFull")} />
      <MetaParam name="BAT1_V_EMPTY" label={t("hardware.battery.vEmpty")} />
      <MetaParam name="BAT1_CAPACITY" label={t("hardware.battery.capacity")} />
      {source === 0 && (
        <>
          <SectionTitle>{t("hardware.battery.sensor")}</SectionTitle>
          <MetaParam name="BAT1_V_DIV" label={t("hardware.battery.voltDiv")} />
          <MetaParam name="BAT1_A_PER_V" label={t("hardware.battery.ampPerVolt")} />
          <SectionTitle>{t("hardware.battery.calibrate")}</SectionTitle>
          <Lead>{t("hardware.battery.calLead")}</Lead>
          <CalibrateRow param="BAT1_V_DIV" label={t("hardware.battery.measuredVoltage")} reported={v} unit="V" minReading={1} />
          <CalibrateRow param="BAT1_A_PER_V" label={t("hardware.battery.measuredCurrent")} reported={a} unit="A" minReading={0.5} />
        </>
      )}
    </div>
  );
}
