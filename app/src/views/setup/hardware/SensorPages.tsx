// Airspeed, rangefinder and optical flow: sensor type, mounting, live reading,
// and the calibrations each one has.
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import {
  AIRSPEED_TYPES,
  FLOW_TYPES,
  I2C_RANGEFINDERS,
  RANGEFINDER_ORIENTS,
  RANGEFINDER_TYPES,
  fitFlow,
  flowScaler,
  isAnalogRangefinder,
  type FlowFit,
  type FlowSample,
} from "../../../lib/hardware";
import { useMavPoll, useMessageRate } from "../../../lib/mavFields";
import { useApp, useVehicle } from "../../../lib/store";
import { ParamNumber, ParamSelect, ParamSeg, SectionTitle, useParam } from "../../../components/ParamControls";
import { Lead } from "../common";
import { MetaParam, usePx4MetaLoaded } from "../px4/MetaParam";
import { QuickPx4 } from "../px4/SensorPages";
import { fmt, namedOptions, Notice, Stat, StatStrip } from "./common";
import { arrow, isolate } from "../../../lib/bidi";

// ---------------------------------------------------------------- airspeed

export function AirspeedPage() {
  const { t } = useTranslation();
  const px4 = useApp((s) => s.t?.firmware === "px4");
  const armed = useVehicle((v) => v.armed, false);
  const airspeed = useVehicle((v) => v.airspeed, NaN);
  const type = useParam("ARSPD_TYPE");
  const [diff, setDiff] = useState(NaN);
  // SCALED_PRESSURE.press_diff carries the airspeed sensor's differential pressure (hPa).
  useMavPoll(["SCALED_PRESSURE.press_diff"], ([d]) => setDiff(d * 100), 250);
  const [busy, setBusy] = useState(false);
  const calibrate = async () => {
    setBusy(true);
    // ArduPilot zeroes the airspeed sensor with the barometer calibration.
    await run(core.baroCal(), "hardware.airspeed.calDone");
    setBusy(false);
  };
  if (px4) return <Px4AirspeedPage airspeed={airspeed} diff={diff} />;
  return (
    <div>
      <SectionTitle>{t("setup.pages.airspeed")}</SectionTitle>
      <Lead>{t("hardware.airspeed.lead")}</Lead>
      <StatStrip>
        <Stat label={t("hardware.airspeed.speed")}>{fmt(airspeed, 1)} m/s</Stat>
        <Stat label={t("hardware.airspeed.pressure")}>{fmt(diff, 1)} Pa</Stat>
      </StatStrip>
      <ParamSelect name="ARSPD_TYPE" label={t("hardware.type")} help={t("setup.rebootNeeded")} options={namedOptions(AIRSPEED_TYPES)} />
      {type === 0 && <Notice>{t("hardware.airspeed.none")}</Notice>}
      {!!type && (
        <>
          <ParamSelect
            name="ARSPD_USE"
            label={t("hardware.airspeed.use")}
            options={[0, 1, 2].map((v) => ({
              v,
              label: t(`hardware.airspeed.useOpt.${v}`),
            }))}
          />
          {type === 2 && <ParamNumber name="ARSPD_PIN" label={t("hardware.pin")} help={t("setup.rebootNeeded")} min={-1} max={255} />}
          <ParamSelect
            name="ARSPD_TUBE_ORDR"
            label={t("hardware.airspeed.tubes")}
            options={[0, 1, 2].map((v) => ({
              v,
              label: t(`hardware.airspeed.tubeOpt.${v}`),
            }))}
          />
          <ParamNumber name="ARSPD_RATIO" label={t("hardware.airspeed.ratio")} help={t("hardware.airspeed.ratioHelp")} step={0.05} min={0.5} max={4} />
          <ParamSeg
            name="ARSPD_AUTOCAL"
            label={t("hardware.airspeed.autocal")}
            help={t("hardware.airspeed.autocalHelp")}
            options={[
              { v: 1, label: t("setup.on") },
              { v: 0, label: t("setup.off") },
            ]}
          />
          <SectionTitle>{t("hardware.airspeed.calTitle")}</SectionTitle>
          <Lead>{t("hardware.airspeed.calLead")}</Lead>
          <div className="px-3 flex items-center gap-2">
            <button className="btn btn-primary" disabled={armed || busy} onClick={() => void calibrate()}>
              {busy ? t("setup.working") : t("setup.calibrate")}
            </button>
            {armed && <span className="text-[11px] text-warn">{t("setup.disarmFirst")}</span>}
          </div>
        </>
      )}
    </div>
  );
}

function Px4AirspeedPage({ airspeed, diff }: { airspeed: number; diff: number }) {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  // SYS_HAS_NUM_ASPD 0: no sensor to calibrate until the operator adds one below.
  const none = useApp((s) => s.params.SYS_HAS_NUM_ASPD?.value === 0);
  const plane = useVehicle((v) => v.class === "plane", false);
  return (
    <div>
      <SectionTitle>{t("setup.pages.airspeed")}</SectionTitle>
      <Lead>{t("hardware.airspeed.lead")}</Lead>
      <StatStrip>
        <Stat label={t("hardware.airspeed.speed")}>{fmt(airspeed, 1)} m/s</Stat>
        <Stat label={t("hardware.airspeed.pressure")}>{fmt(diff, 1)} Pa</Stat>
      </StatStrip>
      {none ? (
        plane && <Notice>{t("hardware.airspeed.none")}</Notice>
      ) : (
        <div className="mx-3 mb-2 max-w-[320px]">
          <QuickPx4 kind="airspeed" title={t("setup.px4.cal.airspeed")} help={t("setup.px4.cal.airspeedHelp")} />
        </div>
      )}
      <MetaParam name="SYS_HAS_NUM_ASPD" label={t("hardware.airspeed.count")} />
      <MetaParam name="FW_USE_AIRSPD" label={t("hardware.airspeed.use")} />
      <MetaParam name="ASPD_PRIMARY" label={t("hardware.airspeed.primary")} />
      <MetaParam name="CAL_AIR_CMODEL" label={t("hardware.airspeed.tubeModel")} />
      <MetaParam name="SENS_DPRES_OFF" label={t("hardware.airspeed.offset")} />
    </div>
  );
}

// ------------------------------------------------------------- rangefinder

export function RangefinderPage() {
  const { t } = useTranslation();
  const px4 = useApp((s) => s.t?.firmware === "px4");
  const hasSecond = useApp((s) => s.params.RNGFND2_TYPE !== undefined);
  const [n, setN] = useState(1);
  const pre = `RNGFND${n}`;
  const type = useParam(`${pre}_TYPE`);
  const [reading, setReading] = useState<{ cm: number; id: number }>({
    cm: NaN,
    id: NaN,
  });
  useMessageRate(132, 5); // DISTANCE_SENSOR
  useMavPoll(["DISTANCE_SENSOR.current_distance", "DISTANCE_SENSOR.id"], ([cm, id]) => setReading({ cm, id }), 200);
  // The latest DISTANCE_SENSOR may be another sensor's; show only this one's.
  const cm = px4 || reading.id === n - 1 ? reading.cm : NaN;
  const live = (
    <StatStrip>
      <Stat label={t("hardware.range.distance")}>{isFinite(cm) ? isolate(`${(cm / 100).toFixed(2)} m`) : "–"}</Stat>
    </StatStrip>
  );
  if (px4) return <Px4RangefinderPage live={live} />;
  return (
    <div>
      <SectionTitle>{t("setup.pages.rangefinder")}</SectionTitle>
      <Lead>{t("hardware.range.lead")}</Lead>
      {hasSecond && (
        <div className="px-3 pb-2">
          <div className="seg">
            {[1, 2].map((i) => (
              <button key={i} data-on={n === i} onClick={() => setN(i)}>
                {t("hardware.range.n", { n: i })}
              </button>
            ))}
          </div>
        </div>
      )}
      {!!type && live}
      <ParamSelect name={`${pre}_TYPE`} label={t("hardware.type")} help={t("setup.rebootNeeded")} options={namedOptions(RANGEFINDER_TYPES)} />
      {type === 0 && <Notice>{t("hardware.range.none")}</Notice>}
      {!!type && (
        <>
          <ParamSelect
            name={`${pre}_ORIENT`}
            label={t("hardware.range.orient")}
            options={RANGEFINDER_ORIENTS.map((v) => ({
              v,
              label: t(`hardware.orient.${v}`),
            }))}
          />
          <ParamNumber name={`${pre}_MIN_CM`} label={t("hardware.range.min")} unit="cm" min={0} max={10000} />
          <ParamNumber name={`${pre}_MAX_CM`} label={t("hardware.range.max")} unit="cm" step={10} min={0} max={100000} />
          <ParamNumber name={`${pre}_GNDCLEAR`} label={t("hardware.range.ground")} help={t("hardware.range.groundHelp")} unit="cm" min={0} max={250} />
          {I2C_RANGEFINDERS.has(type ?? -1) && (
            <ParamNumber name={`${pre}_ADDR`} label={t("hardware.i2cAddr")} help={t("setup.rebootNeeded")} min={0} max={127} />
          )}
          {isAnalogRangefinder(type) && (
            <>
              <ParamNumber name={`${pre}_PIN`} label={t("hardware.pin")} help={t("setup.rebootNeeded")} min={-1} max={255} />
              <ParamNumber name={`${pre}_SCALING`} label={t("hardware.range.scaling")} unit="m/V" step={0.1} min={0} max={100} />
              <ParamNumber name={`${pre}_OFFSET`} label={t("hardware.range.offset")} unit="V" step={0.01} min={-5} max={5} />
            </>
          )}
        </>
      )}
    </div>
  );
}

const PX4_RANGE_DRIVERS = ["SENS_EN_LL40LS", "SENS_EN_SF0X", "SENS_EN_SF1XX", "SENS_EN_TF02PRO", "SENS_EN_MB12XX"];

function Px4RangefinderPage({ live }: { live: React.ReactNode }) {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  // A joined string, not an array: a new array each render makes zustand re-render forever.
  const drivers = useApp((s) => PX4_RANGE_DRIVERS.filter((n) => s.params[n] !== undefined).join(","))
    .split(",")
    .filter(Boolean);
  return (
    <div>
      <SectionTitle>{t("setup.pages.rangefinder")}</SectionTitle>
      <Lead>{t("hardware.range.lead")}</Lead>
      {live}
      {drivers.map((d) => (
        <MetaParam key={d} name={d} label={d} />
      ))}
      <MetaParam name="EKF2_RNG_CTRL" label={t("hardware.range.ekfUse")} />
      <MetaParam name="EKF2_HGT_REF" label={t("hardware.range.hgtRef")} />
      <MetaParam name="EKF2_RNG_POS_X" label={t("hardware.posX")} />
      <MetaParam name="EKF2_RNG_POS_Y" label={t("hardware.posY")} />
      <MetaParam name="EKF2_RNG_POS_Z" label={t("hardware.posZ")} />
    </div>
  );
}

// ------------------------------------------------------------ optical flow

const FLOW_KEYS = [
  "OPTICAL_FLOW.quality",
  "OPTICAL_FLOW.flow_rate_x",
  "OPTICAL_FLOW.flow_rate_y",
  "OPTICAL_FLOW.flow_comp_m_x",
  "OPTICAL_FLOW.flow_comp_m_y",
  "OPTICAL_FLOW.time_usec",
];
/** Below this quality (0..255) a sample says nothing. */
const MIN_QUALITY = 50;

export function FlowPage() {
  const { t } = useTranslation();
  const px4 = useApp((s) => s.t?.firmware === "px4");
  const type = useParam("FLOW_TYPE");
  const [live, setLive] = useState({
    q: NaN,
    fx: NaN,
    fy: NaN,
    bx: NaN,
    by: NaN,
  });
  const [capturing, setCapturing] = useState(false);
  const samples = useRef<{ x: FlowSample[]; y: FlowSample[]; last: number }>({
    x: [],
    y: [],
    last: NaN,
  });
  const [fit, setFit] = useState<{ x: FlowFit | null; y: FlowFit | null }>({
    x: null,
    y: null,
  });
  useMessageRate(100, 10, !px4); // OPTICAL_FLOW
  useMessageRate(106, 10, px4); // OPTICAL_FLOW_RAD
  useMavPoll(px4 ? ["OPTICAL_FLOW_RAD.quality"] : FLOW_KEYS, (v) => {
    if (px4) return setLive({ q: v[0], fx: NaN, fy: NaN, bx: NaN, by: NaN });
    const [q, fx, fy, cx, cy, at] = v;
    // ArduPilot sends flow_comp_m = flow rate − body rate.
    const s = { q, fx, fy, bx: fx - cx, by: fy - cy };
    setLive(s);
    const buf = samples.current;
    if (capturing && at !== buf.last && q >= MIN_QUALITY) {
      buf.last = at;
      buf.x.push({ flow: s.fx, body: s.bx });
      buf.y.push({ flow: s.fy, body: s.by });
      if (buf.x.length > 2000) {
        buf.x.shift();
        buf.y.shift();
      }
      setFit({ x: fitFlow(buf.x), y: fitFlow(buf.y) });
    }
  });
  if (px4) return <Px4FlowPage quality={live.q} />;

  const start = () => {
    samples.current = { x: [], y: [], last: NaN };
    setFit({ x: null, y: null });
    setCapturing(true);
  };
  return (
    <div>
      <SectionTitle>{t("setup.pages.flow")}</SectionTitle>
      <Lead>{t("hardware.flow.lead")}</Lead>
      {!!type && (
        <StatStrip>
          <Stat label={t("hardware.flow.quality")} tone={!isFinite(live.q) ? undefined : live.q >= MIN_QUALITY ? "ok" : "warn"}>
            {fmt(live.q, 0)}
          </Stat>
          <Stat label={t("hardware.flow.rateX")}>
            {fmt(live.fx, 2)} <span className="text-dim text-[11px]">/ {fmt(live.bx, 2)}</span>
          </Stat>
          <Stat label={t("hardware.flow.rateY")}>
            {fmt(live.fy, 2)} <span className="text-dim text-[11px]">/ {fmt(live.by, 2)}</span>
          </Stat>
        </StatStrip>
      )}
      <ParamSelect name="FLOW_TYPE" label={t("hardware.type")} help={t("setup.rebootNeeded")} options={namedOptions(FLOW_TYPES)} />
      {type === 0 && <Notice>{t("hardware.flow.none")}</Notice>}
      {!!type && (
        <>
          <ParamNumber name="FLOW_ORIENT_YAW" label={t("hardware.flow.yaw")} unit="°" scale={0.01} step={45} min={-180} max={180} />
          <ParamNumber name="FLOW_POS_X" label={t("hardware.posX")} unit="m" step={0.01} min={-5} max={5} />
          <ParamNumber name="FLOW_POS_Y" label={t("hardware.posY")} unit="m" step={0.01} min={-5} max={5} />
          <ParamNumber name="FLOW_POS_Z" label={t("hardware.posZ")} unit="m" step={0.01} min={-5} max={5} />
          <ParamNumber name="FLOW_ADDR" label={t("hardware.i2cAddr")} help={t("setup.rebootNeeded")} min={0} max={127} />
          <ParamSelect
            name="EK3_SRC1_VELXY"
            label={t("hardware.flow.ekfSource")}
            help={t("hardware.flow.ekfSourceHelp")}
            options={[0, 3, 5, 6, 7].map((v) => ({
              v,
              label: t(`hardware.flow.src.${v}`),
            }))}
          />

          <SectionTitle>{t("hardware.flow.calTitle")}</SectionTitle>
          <Lead>{t("hardware.flow.calLead")}</Lead>
          <div className="mx-3 rounded-lg border border-line bg-panel p-3">
            <div className="flex items-center gap-2">
              {capturing ? (
                <button className="btn" onClick={() => setCapturing(false)}>
                  {t("hardware.flow.stop")}
                </button>
              ) : (
                <button className="btn btn-primary" onClick={start}>
                  {fit.x || fit.y ? t("hardware.flow.again") : t("hardware.flow.start")}
                </button>
              )}
              {capturing && <span className="text-[11.5px] text-muted">{t("hardware.flow.rock")}</span>}
            </div>
            <div className="mt-2 grid grid-cols-2 gap-3">
              <FlowAxis axis="X" fit={fit.x} param="FLOW_FXSCALER" />
              <FlowAxis axis="Y" fit={fit.y} param="FLOW_FYSCALER" />
            </div>
            <FlowApply fit={fit} onDone={() => setCapturing(false)} />
          </div>
        </>
      )}
    </div>
  );
}

function FlowAxis({ axis, fit, param }: { axis: string; fit: FlowFit | null; param: string }) {
  const { t } = useTranslation();
  const old = useParam(param);
  const next = fit && old !== undefined ? flowScaler(old, fit.ratio) : null;
  return (
    <div className="text-[11.5px]">
      <b>{t("hardware.flow.axis", { axis })}</b>
      {!fit ? (
        <div className="text-dim">{t("hardware.flow.waiting")}</div>
      ) : fit.ratio < 0 ? (
        <div className="text-bad">{t("hardware.flow.reversed")}</div>
      ) : (
        <div className="num">
          {t("hardware.flow.ratio", {
            ratio: fit.ratio.toFixed(2),
            r: fit.r.toFixed(2),
            n: fit.n,
          })}
          <div className={fit.r < 0.8 ? "text-warn" : "text-dim"}>
            {fit.r < 0.8 ? t("hardware.flow.noisy") : next === null ? t("hardware.flow.outOfRange") : `${isolate(`${param}: ${old}`)} ${arrow()} ${isolate(String(next))}`}
          </div>
        </div>
      )}
    </div>
  );
}

function FlowApply({ fit, onDone }: { fit: { x: FlowFit | null; y: FlowFit | null }; onDone: () => void }) {
  const { t } = useTranslation();
  const ox = useParam("FLOW_FXSCALER");
  const oy = useParam("FLOW_FYSCALER");
  const good = (f: FlowFit | null) => !!f && f.ratio > 0 && f.r >= 0.8;
  const nx = good(fit.x) && ox !== undefined ? flowScaler(ox, fit.x!.ratio) : null;
  const ny = good(fit.y) && oy !== undefined ? flowScaler(oy, fit.y!.ratio) : null;
  if (nx === null && ny === null) return null;
  const apply = async () => {
    const values: [string, number][] = [];
    if (nx !== null) values.push(["FLOW_FXSCALER", nx]);
    if (ny !== null) values.push(["FLOW_FYSCALER", ny]);
    if ((await run(core.setParams(values), "hardware.flow.applied")) !== undefined) onDone();
  };
  return (
    <div className="mt-3 flex justify-end">
      <button className="btn btn-primary" onClick={() => void apply()}>
        {t("hardware.flow.apply")}
      </button>
    </div>
  );
}

function Px4FlowPage({ quality }: { quality: number }) {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  return (
    <div>
      <SectionTitle>{t("setup.pages.flow")}</SectionTitle>
      <Lead>{t("hardware.flow.lead")}</Lead>
      <StatStrip>
        <Stat label={t("hardware.flow.quality")}>{fmt(quality, 0)}</Stat>
      </StatStrip>
      <MetaParam name="EKF2_OF_CTRL" label={t("hardware.flow.ekfUse")} />
      <MetaParam name="SENS_FLOW_ROT" label={t("hardware.flow.yaw")} />
      <MetaParam name="SENS_FLOW_SCALE" label={t("hardware.flow.scale")} />
      <MetaParam name="EKF2_OF_QMIN" label={t("hardware.flow.qmin")} />
      <MetaParam name="EKF2_OF_POS_X" label={t("hardware.posX")} />
      <MetaParam name="EKF2_OF_POS_Y" label={t("hardware.posY")} />
      <MetaParam name="EKF2_OF_POS_Z" label={t("hardware.posZ")} />
    </div>
  );
}
