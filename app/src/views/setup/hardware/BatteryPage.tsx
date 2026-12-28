// Battery monitor: every monitor the firmware has (ArduPilot BATT … BATTG,
// PX4 BAT1-3, ACFLY Bat_/Bat2_), live readings per monitor, sensor and board
// presets (Mission Planner's Sensor and HW Ver lists, checked against its
// source in hardware.test.ts), calibration against a meter with the new
// factor shown before it is written, current offset zeroing, the monitor's
// own low-battery failsafe, and MavCraft's own low-battery alert.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import {
  acflyCurveError,
  acflyPercent,
  analogSensors,
  BATT_BOARDS,
  BATT_MONITORS,
  BATT_SENSORS,
  battInUse,
  battInstances,
  battPrefix,
  isAnalogMonitor,
  matchBoard,
  matchSensor,
  px4BatInstances,
  sensorWrites,
  splitWrites,
  type BattSensor,
} from "../../../lib/hardware";
import { useBatteries, watchBatteries } from "../../../lib/battery";
import { useAlerts } from "../../../lib/alerts";
import { useMonitorParams } from "../../../lib/batteryParams";
import { docFor, loadArduPilotDocs, useParamDocs, valueList } from "../../../lib/paramDocs";
import { useApp, useVehicle } from "../../../lib/store";
import { ParamNumber, ParamSelect, Row, SectionTitle, useParam } from "../../../components/ParamControls";
import { NumField } from "../../../components/settings/AlertsDrawer";
import { Lead } from "../common";
import { MetaParam, usePx4MetaLoaded } from "../px4/MetaParam";
import { RebootToSee } from "../px4/RebootToSee";
import { BitChips } from "../acfly/AcflyPages";
import { CalibrateRow, fmt, Notice, Stat, StatStrip, ZeroOffsetRow, namedOptions } from "./common";
import { isolate } from "../../../lib/bidi";

/**
 * Preset writes waiting for a reboot (ArduPilot creates a monitor's scale
 * parameters only at boot), by "sysid:prefix". Written once they appear.
 */
const pendingPresets = new Map<string, { name: string; writes: [string, number][] }>();

/** Live readings of battery `n` (1-based): BATTERY_STATUS id n-1, else the HUD's battery 1/2. */
function useLiveBattery(n: number) {
  useEffect(() => watchBatteries(), []);
  const sysid = useApp((s) => s.t?.sysid);
  const b = useBatteries((s) => (s.view && s.view.sysid === sysid ? s.view.batteries.filter((x) => x.id === n - 1).sort((x, y) => x.compid - y.compid)[0] : undefined));
  const v1 = useVehicle((t) => (n === 1 ? t.battery_voltage : n === 2 ? t.battery2_voltage : NaN), NaN);
  const a1 = useVehicle((t) => (n === 1 ? t.battery_current : n === 2 ? t.battery2_current : NaN), NaN);
  const p1 = useVehicle((t) => (n === 1 ? t.battery_remaining : n === 2 ? t.battery2_remaining : -1), -1);
  if (b)
    return {
      seen: true,
      v: b.voltage ?? NaN,
      a: b.current ?? NaN,
      pct: b.remaining ?? -1,
      used: b.used_mah,
      cells: b.cells.length,
    };
  return { seen: isFinite(v1) && v1 > 0, v: v1, a: a1 < 0 && n <= 2 ? NaN : a1, pct: p1, used: null, cells: 0 };
}

function LiveBattery({ n, monitor }: { n: number; monitor?: number }) {
  const { t } = useTranslation();
  const { v, a, pct, used, seen } = useLiveBattery(n);
  // A monitor that is on but reads no voltage: wrong pins, not rebooted, or no battery.
  const dead = monitor !== undefined && monitor > 0 && (!seen || !(v > 0.5));
  return (
    <>
      <StatStrip>
        <Stat label={t("hardware.battery.voltage")} tone={dead ? "warn" : undefined}>
          {fmt(v, 2)} V
        </Stat>
        <Stat label={t("hardware.battery.current")}>{fmt(a, 2)} A</Stat>
        <Stat label={t("hardware.battery.used")}>{used === null || used === undefined ? "–" : isolate(`${Math.round(used)} mAh`)}</Stat>
        <Stat label={t("hardware.battery.remaining")}>{pct < 0 ? "–" : isolate(`${pct} %`)}</Stat>
      </StatStrip>
      {dead && <Notice tone="warn">{t("hardware.battery.noReading")}</Notice>}
    </>
  );
}

/** One button per monitor, with its live voltage, plus "Add monitor". */
function MonitorTabs({ list, all, n, setN, label, onAdd }: { list: number[]; all: number[]; n: number; setN: (n: number) => void; label: (n: number) => string; onAdd?: boolean }) {
  const { t } = useTranslation();
  const free = all.filter((i) => !list.includes(i));
  if (list.length <= 1 && (!onAdd || free.length === 0)) return null;
  return (
    <div className="px-3 pb-2 flex flex-wrap items-center gap-2">
      <div className="seg flex-wrap">
        {list.map((i) => (
          <button key={i} data-on={n === i} onClick={() => setN(i)}>
            <TabLabel n={i} label={label(i)} />
          </button>
        ))}
      </div>
      {onAdd && free.length > 0 && (
        <select className="input h-6 pe-6 text-[11px]" value="" onChange={(e) => e.target.value && setN(Number(e.target.value))} aria-label={t("hardware.battery.add")}>
          <option value="">{t("hardware.battery.add")}</option>
          {free.map((i) => (
            <option key={i} value={i}>
              {label(i)}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

function TabLabel({ n, label }: { n: number; label: string }) {
  const { v } = useLiveBattery(n);
  return (
    <>
      {label}
      {v > 0.5 && <span className="num ms-1.5 opacity-70">{fmt(v, 1)} V</span>}
    </>
  );
}

export function BatteryPage() {
  const fw = useApp((s) => s.t?.firmware);
  const acfly = useApp((s) => s.t?.flavor === "acfly");
  if (acfly) return <AcflyBatteryPage />;
  return fw === "px4" ? <Px4BatteryPage /> : <ApBatteryPage />;
}

/** The sensor list (Mission Planner's "Sensor"): writes the monitor type and scales. */
function SensorSelect({ value, sensors, onPick }: { value: string; sensors: BattSensor[]; onPick: (s: BattSensor) => void }) {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  return (
    <Row label={t("hardware.battery.preset")} help={t("hardware.battery.presetHelp")}>
      <select
        className="input pe-6 max-w-[300px]"
        value={value}
        disabled={armed}
        onChange={(e) => {
          const s = sensors.find((m) => m.id === e.target.value);
          if (s) onPick(s);
        }}
      >
        <option value="">{t("hardware.battery.custom")}</option>
        {sensors.map((p) => (
          <option key={p.id} value={p.id} title={p.source}>
            {p.name}
          </option>
        ))}
      </select>
    </Row>
  );
}

function ApBatteryPage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const sysid = useApp((s) => s.t?.sysid);
  const docs = useParamDocs((s) => s.params);
  useEffect(() => {
    if (sysid) void loadArduPilotDocs(`${sysid}:ardupilot`);
  }, [sysid]);
  const all = battInstances(params);
  const inUse = battInUse(params);
  const [n, setN] = useState(1);
  const pre = battPrefix(all.includes(n) ? n : 1);
  const monitor = useParam(`${pre}_MONITOR`);
  const mult = useParam(`${pre}_VOLT_MULT`);
  const apv = useParam(`${pre}_AMP_PERVLT`);
  const vPin = useParam(`${pre}_VOLT_PIN`);
  const cPin = useParam(`${pre}_CURR_PIN`);
  const armed = useVehicle((v) => v.armed, false);
  const { v, a } = useLiveBattery(n);
  const reading = useApp((s) => !!s.paramProgress);
  useMonitorParams(pre);
  const analog = isAnalogMonitor(monitor);
  // Just switched on: ArduPilot adds an analog monitor's pins and scales when it starts.
  const starting = analog && !reading && mult === undefined;
  const withCurrent = monitor !== 3;
  const shown = (i: number) => t("hardware.battery.monitorN", { n: i });
  const tabs = inUse.includes(n) ? inUse : [...inUse, n].sort((x, y) => x - y);

  // The monitor's sensor now: analog by its scales, digital by its type.
  const sensor = analog ? matchSensor(mult, withCurrent ? apv : undefined) : BATT_SENSORS.find((s) => s.voltMult === undefined && s.monitor === monitor && Object.entries(s.extra ?? {}).every(([k, x]) => params[`${pre}_${k}`]?.value === x));
  const board = analog ? matchBoard(vPin, withCurrent ? cPin : undefined) : undefined;

  // Every monitor type this firmware knows (from its parameter docs), else ours.
  const monitorDoc = docFor(docs, `${pre}_MONITOR`) ?? docFor(docs, "BATT_MONITOR");
  const monitorOptions = valueList(monitorDoc).length ? valueList(monitorDoc) : namedOptions(BATT_MONITORS);
  const actDoc = docFor(docs, `${pre}_FS_LOW_ACT`) ?? docFor(docs, "BATT_FS_LOW_ACT");
  // Action numbers mean different things per vehicle (Copter 1 = Land, Plane
  // 1 = RTL): only offer names from this vehicle's own docs.
  const actions = valueList(actDoc);

  const pendingKey = `${sysid}:${pre}`;
  const pending = pendingPresets.get(pendingKey);
  const [, rerender] = useState(0);
  const applySensor = (s: BattSensor) => {
    const { now, later } = splitWrites(sensorWrites(s, pre, monitor === 3), (k) => params[k] !== undefined);
    if (later.length) pendingPresets.set(pendingKey, { name: s.name, writes: later });
    else pendingPresets.delete(pendingKey);
    rerender((x) => x + 1);
    void run(core.setParams(now), later.length ? "hardware.battery.presetAfterReboot" : "hardware.battery.presetApplied", { name: s.name });
  };
  // After the reboot the parameters are there: finish the preset.
  useEffect(() => {
    if (!pending || !pending.writes.every(([k]) => params[k] !== undefined)) return;
    pendingPresets.delete(pendingKey);
    rerender((x) => x + 1);
    void run(core.setParams(pending.writes), "hardware.battery.presetApplied", { name: pending.name });
  }, [pending, params, pendingKey]);
  const applyBoard = (mpIndex: number) => {
    const b = BATT_BOARDS.find((x) => x.mpIndex === mpIndex);
    if (!b) return;
    const w: [string, number][] = [[`${pre}_VOLT_PIN`, b.voltPin]];
    if (withCurrent && cPin !== undefined) w.push([`${pre}_CURR_PIN`, b.currPin]);
    void run(core.setParams(w), "hardware.battery.boardApplied", { name: b.name });
  };

  return (
    <div>
      <SectionTitle>{t("setup.pages.battery")}</SectionTitle>
      <Lead>{t("hardware.battery.lead")}</Lead>
      <MonitorTabs list={tabs} all={all} n={n} setN={setN} label={shown} onAdd />
      <LiveBattery n={n} monitor={starting ? undefined : monitor} />
      <ParamSelect name={`${pre}_MONITOR`} label={t("hardware.battery.monitor")} help={t("setup.rebootNeeded")} options={monitorOptions} />
      {monitor === 0 && <Notice>{n === 1 ? t("hardware.battery.disabled") : t("hardware.battery.disabledN")}</Notice>}
      {monitor !== undefined && monitor > 0 && <SensorSelect value={sensor?.id ?? ""} sensors={BATT_SENSORS} onPick={applySensor} />}
      {monitor === 0 && n > 1 && (
        <SensorSelect value="" sensors={BATT_SENSORS} onPick={applySensor} />
      )}
      {pending && <Notice tone="warn">{t("hardware.battery.presetPending", { name: pending.name })}</Notice>}
      {starting && <RebootToSee body="hardware.battery.rebootToSee" />}
      {monitor === 8 && <Notice>{t("hardware.battery.canNote")}</Notice>}
      <ParamNumber name={`${pre}_CAPACITY`} label={t("hardware.battery.capacity")} unit="mAh" step={100} min={0} max={1000000} />
      {monitor === 10 && (
        <BitChips
          name={`${pre}_SUM_MASK`}
          label={t("hardware.battery.sumMask")}
          help={t("hardware.battery.sumMaskHelp")}
          bits={all.filter((i) => i !== n).map((i) => ({ bit: i - 1, label: shown(i) }))}
        />
      )}

      {analog && !starting && (
        <>
          <SectionTitle>{t("hardware.battery.pins")}</SectionTitle>
          <Row label={t("hardware.battery.board")} help={t("hardware.battery.boardHelp")}>
            <select className="input pe-6 max-w-[300px]" value={board?.mpIndex ?? ""} disabled={armed} onChange={(e) => e.target.value !== "" && applyBoard(Number(e.target.value))}>
              <option value="">{t("hardware.battery.boardOther", { v: vPin ?? "–", c: cPin ?? "–" })}</option>
              {BATT_BOARDS.map((b) => (
                <option key={b.mpIndex} value={b.mpIndex}>
                  {b.name}
                </option>
              ))}
            </select>
          </Row>
          <ParamNumber name={`${pre}_VOLT_PIN`} label={t("hardware.battery.voltPin")} help={t("setup.rebootNeeded")} min={-1} max={255} />
          {withCurrent && <ParamNumber name={`${pre}_CURR_PIN`} label={t("hardware.battery.currPin")} help={t("setup.rebootNeeded")} min={-1} max={255} />}
          <ParamNumber name={`${pre}_VOLT_MULT`} label={t("hardware.battery.voltMult")} step={0.01} min={0} max={1000} />
          {withCurrent && <ParamNumber name={`${pre}_AMP_PERVLT`} label={t("hardware.battery.ampPerVolt")} unit="A/V" step={0.1} min={0} max={10000} />}
          {withCurrent && <ParamNumber name={`${pre}_AMP_OFFSET`} label={t("hardware.battery.ampOffset")} unit="V" step={0.01} min={-1} max={1} />}

          <SectionTitle>{t("hardware.battery.calibrate")}</SectionTitle>
          <Lead>{t("hardware.battery.calLead")}</Lead>
          <CalibrateRow param={`${pre}_VOLT_MULT`} label={t("hardware.battery.measuredVoltage")} reported={v} unit="V" minReading={1} />
          {withCurrent && <CalibrateRow param={`${pre}_AMP_PERVLT`} label={t("hardware.battery.measuredCurrent")} reported={a} unit="A" minReading={0.5} />}
          {withCurrent && <ZeroOffsetRow param={`${pre}_AMP_OFFSET`} ampPerVolt={apv} reported={a} label={t("hardware.battery.zeroCurrent")} />}
        </>
      )}

      {monitor !== undefined && monitor > 0 && (
        <>
          <SectionTitle>{t("hardware.battery.failsafe")}</SectionTitle>
          <Lead>{t("hardware.battery.failsafeLead")}</Lead>
          <ParamNumber name={`${pre}_LOW_VOLT`} label={t("failsafe.lowVolt")} help={t("failsafe.zeroOff")} unit="V" step={0.1} min={0} max={1000} />
          <ParamNumber name={`${pre}_LOW_MAH`} label={t("failsafe.lowMah")} help={t("failsafe.zeroOff")} unit="mAh" step={100} min={0} />
          <FsAction name={`${pre}_FS_LOW_ACT`} label={t("failsafe.lowAction")} options={actions} />
          <ParamNumber name={`${pre}_CRT_VOLT`} label={t("failsafe.critVolt")} help={t("failsafe.zeroOff")} unit="V" step={0.1} min={0} max={1000} />
          <ParamNumber name={`${pre}_CRT_MAH`} label={t("hardware.battery.critMah")} help={t("failsafe.zeroOff")} unit="mAh" step={100} min={0} />
          <FsAction name={`${pre}_FS_CRT_ACT`} label={t("failsafe.critAction")} options={actions} />
          <ParamNumber name={`${pre}_ARM_VOLT`} label={t("hardware.battery.armVolt")} help={t("hardware.battery.armHelp")} unit="V" step={0.1} min={0} max={1000} />
          <ParamNumber name={`${pre}_ARM_MAH`} label={t("hardware.battery.armMah")} help={t("hardware.battery.armHelp")} unit="mAh" step={100} min={0} />
          <FailsafeLink />
          {n === 1 ? <GcsAlert /> : <Notice>{t("hardware.battery.alertFirstOnly")}</Notice>}
        </>
      )}
    </div>
  );
}

/** A failsafe action: named from the vehicle's docs, else the plain number. */
function FsAction({ name, label, options }: { name: string; label: string; options: { v: number; label: string }[] }) {
  const { t } = useTranslation();
  if (options.length) return <ParamSelect name={name} label={label} options={options} />;
  return <ParamNumber name={name} label={label} help={t("hardware.battery.actionNoDocs")} min={0} max={20} />;
}

function FailsafeLink() {
  const { t } = useTranslation();
  return (
    <div className="px-3 pb-2">
      <button className="text-primary text-[11.5px] hover:underline" onClick={() => useApp.getState().set({ setupPage: "failsafe" })}>
        {t("hardware.battery.openFailsafe")} ›
      </button>
    </div>
  );
}

/** Mission Planner's "MP Alert on Low Battery": MavCraft's own warning, spoken and on the HUD. */
function GcsAlert() {
  const { t } = useTranslation();
  const a = useAlerts();
  return (
    <>
      <SectionTitle>{t("hardware.battery.gcsAlert")}</SectionTitle>
      <Lead>{t("hardware.battery.gcsAlertLead")}</Lead>
      <Row label={t("hardware.battery.sayAlert")}>
        <input type="checkbox" className="accent-primary" checked={a.sayBattery} onChange={(e) => a.set({ sayBattery: e.target.checked })} />
      </Row>
      <Row label={t("alerts.battLowV")} help={t("alerts.battVHelp")}>
        <NumField value={a.battLowV} step={0.1} digits={2} unit="V" onCommit={(v) => a.set({ battLowV: v })} />
      </Row>
      <Row label={t("alerts.battLowPct")}>
        <NumField value={a.battLowPct} digits={0} max={100} unit="%" onCommit={(v) => a.set({ battLowPct: v })} />
      </Row>
      <Row label={t("alerts.battCritPct")}>
        <NumField value={a.battCritPct} digits={0} max={100} unit="%" onCommit={(v) => a.set({ battCritPct: v })} />
      </Row>
      <div className="px-3 pb-2">
        <button className="text-primary text-[11.5px] hover:underline" onClick={() => useApp.getState().openDrawer("alerts")}>
          {t("hardware.battery.moreAlerts")} ›
        </button>
      </div>
    </>
  );
}

function Px4BatteryPage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  const params = useApp((s) => s.params);
  const list = px4BatInstances(params);
  const [n, setN] = useState(1);
  const pre = `BAT${list.includes(n) ? n : 1}`;
  const source = useParam(`${pre}_SOURCE`);
  const div = useParam(`${pre}_V_DIV`);
  const apv = useParam(`${pre}_A_PER_V`);
  const { v, a } = useLiveBattery(n);
  // A board without analog inputs has no scale to set, though 0 is the default source there too.
  const analog = source === 0 && div !== undefined;
  const sensor = matchSensor(div, apv);
  const applySensor = (s: BattSensor) => {
    if (s.voltMult === undefined) return;
    const w: [string, number][] = [[`${pre}_V_DIV`, s.voltMult]];
    if (s.ampPerVolt !== undefined && apv !== undefined) w.push([`${pre}_A_PER_V`, s.ampPerVolt]);
    // PX4 has one current offset for all analog batteries (BAT_V_OFFS_CURR,
    // analog_battery.cpp); a preset without one sets it back to 0.
    if (s.ampPerVolt !== undefined && params.BAT_V_OFFS_CURR !== undefined) w.push(["BAT_V_OFFS_CURR", s.ampOffset ?? 0]);
    void run(core.setParams(w), "hardware.battery.presetApplied", { name: s.name });
  };
  return (
    <div>
      <SectionTitle>{t("setup.pages.battery")}</SectionTitle>
      <Lead>{t("hardware.battery.lead")}</Lead>
      <MonitorTabs list={list} all={list} n={n} setN={setN} label={(i) => t("hardware.battery.monitorN", { n: i })} />
      <LiveBattery n={n} monitor={source !== undefined && source >= 0 ? 1 : 0} />
      <MetaParam name={`${pre}_SOURCE`} label={t("hardware.battery.px4Source")} />
      <MetaParam name={`${pre}_N_CELLS`} label={t("hardware.battery.cells")} />
      <MetaParam name={`${pre}_V_CHARGED`} label={t("hardware.battery.vFull")} />
      <MetaParam name={`${pre}_V_EMPTY`} label={t("hardware.battery.vEmpty")} />
      <MetaParam name={`${pre}_V_LOAD_DROP`} label={t("hardware.battery.loadDrop")} />
      <MetaParam name={`${pre}_R_INTERNAL`} label={t("hardware.battery.rInternal")} />
      <MetaParam name={`${pre}_CAPACITY`} label={t("hardware.battery.capacity")} />
      {analog && (
        <>
          <SectionTitle>{t("hardware.battery.sensor")}</SectionTitle>
          <SensorSelect value={sensor?.id ?? ""} sensors={analogSensors()} onPick={applySensor} />
          <MetaParam name={`${pre}_V_CHANNEL`} label={t("hardware.battery.voltPin")} />
          <MetaParam name={`${pre}_I_CHANNEL`} label={t("hardware.battery.currPin")} />
          <MetaParam name={`${pre}_V_DIV`} label={t("hardware.battery.voltDiv")} />
          <MetaParam name={`${pre}_A_PER_V`} label={t("hardware.battery.ampPerVolt")} />
          <MetaParam name="BAT_V_OFFS_CURR" label={t("hardware.battery.ampOffset")} help={list.length > 1 ? t("hardware.battery.px4SharedOffset") : undefined} />
          <SectionTitle>{t("hardware.battery.calibrate")}</SectionTitle>
          <Lead>{t("hardware.battery.calLead")}</Lead>
          <CalibrateRow param={`${pre}_V_DIV`} label={t("hardware.battery.measuredVoltage")} reported={v} unit="V" minReading={1} />
          <CalibrateRow param={`${pre}_A_PER_V`} label={t("hardware.battery.measuredCurrent")} reported={a} unit="A" minReading={0.5} />
          <ZeroOffsetRow param="BAT_V_OFFS_CURR" ampPerVolt={apv} reported={a} label={t("hardware.battery.zeroCurrent")} />
        </>
      )}
      <SectionTitle>{t("hardware.battery.failsafe")}</SectionTitle>
      <Lead>{t("hardware.battery.px4FailsafeLead")}</Lead>
      <MetaParam name="BAT_LOW_THR" label={t("hardware.battery.px4Low")} scale={100} unit="%" />
      <MetaParam name="BAT_CRIT_THR" label={t("hardware.battery.px4Crit")} scale={100} unit="%" />
      <MetaParam name="BAT_EMERGEN_THR" label={t("hardware.battery.px4Emergency")} scale={100} unit="%" />
      <MetaParam name="COM_LOW_BAT_ACT" label={t("failsafe.lowAction")} />
      <FailsafeLink />
      {n === 1 ? <GcsAlert /> : <Notice>{t("hardware.battery.alertFirstOnly")}</Notice>}
    </div>
  );
}

/**
 * ACFLY: Bat_ (and Bat2_ when the board has it). Voltage = pin volts ×
 * Bat_VoltMKp, current = pin volts × Bat_CurrentMKp (drv_ADC.cpp); the
 * charge left follows an 11-point curve around Bat_STVoltage.
 */
function AcflyBatteryPage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const list = [1, 2].filter((i) => params[i === 1 ? "Bat_VoltMKp" : "Bat2_STVoltage"] !== undefined);
  const [n, setN] = useState(1);
  const pre = n === 2 && list.includes(2) ? "Bat2" : "Bat";
  const { v, a } = useLiveBattery(n);
  const st = useParam(`${pre}_STVoltage`);
  return (
    <div>
      <SectionTitle>{t("setup.pages.battery")}</SectionTitle>
      <Lead>{t("hardware.battery.acflyLead")}</Lead>
      <MonitorTabs list={list} all={list} n={n} setN={setN} label={(i) => t("hardware.battery.monitorN", { n: i })} />
      <LiveBattery n={n} monitor={1} />
      <ParamNumber name={`${pre}_STVoltage`} label={t("acfly.stVolt")} help={t("acfly.stVoltHelp")} unit="V" step={0.1} min={0} max={100} />
      <ParamNumber name={`${pre}_Capacity`} label={t("hardware.battery.capacity")} unit="Wh" step={10} min={0} max={100000} />
      <SectionTitle>{t("hardware.battery.sensor")}</SectionTitle>
      <ParamNumber name={`${pre}_VoltMKp`} label={t("hardware.battery.voltMult")} step={0.01} min={1} max={100} />
      <ParamNumber name={`${pre}_CurrentMKp`} label={t("hardware.battery.ampPerVolt")} unit="A/V" step={0.1} min={0.1} max={1000} />
      <SectionTitle>{t("hardware.battery.calibrate")}</SectionTitle>
      <Lead>{t("hardware.battery.calLead")}</Lead>
      <CalibrateRow param={`${pre}_VoltMKp`} label={t("hardware.battery.measuredVoltage")} reported={v} unit="V" minReading={1} />
      <CalibrateRow param={`${pre}_CurrentMKp`} label={t("hardware.battery.measuredCurrent")} reported={a} unit="A" minReading={0.5} />
      {st !== undefined && <AcflyCurve pre={pre} st={st} volts={v} />}
      <FailsafeLink />
      {n === 1 && <GcsAlert />}
    </div>
  );
}

/** The 0-100 % voltage curve, shown as pack volts; offsets must rise. */
function AcflyCurve({ pre, st, volts }: { pre: string; st: number; volts: number }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const names = Array.from({ length: 11 }, (_, i) => `${pre}_VoltP${i}`);
  const pts = names.map((k) => params[k]?.value);
  if (pts.some((p) => p === undefined)) return null;
  const bad = acflyCurveError(pts);
  const pct = acflyPercent(volts, st, pts as number[]);
  return (
    <>
      <SectionTitle>{t("hardware.battery.curve")}</SectionTitle>
      <Lead>{t("hardware.battery.curveLead", { st: fmt(st, 2), pct: isFinite(pct) && volts > 0.5 ? isolate(`${Math.round(pct)} %`) : "–" })}</Lead>
      {bad !== null && <Notice tone="warn">{t("hardware.battery.curveBad", { a: (bad - 1) * 10, b: bad * 10 })}</Notice>}
      {names.map((k, i) => (
        <ParamNumber key={k} name={k} label={t("hardware.battery.curvePoint", { pct: i * 10, v: fmt(st + (pts[i] as number), 2) })} unit="V" step={0.05} min={-50} max={50} />
      ))}
    </>
  );
}
