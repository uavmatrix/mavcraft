// Rangefinders: sensor type, how it is wired (serial port, I2C address, CAN
// protocol or pins), where it points and its live reading. What stops a sensor
// from starting is said at the top, with a button that fixes it where the
// fix is certain. The rules are in lib/rangefinder.ts.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { hasBit } from "../../../lib/paramDocs";
import { guard } from "../../../lib/safety";
import { tools } from "../../../lib/tools";
import { RANGEFINDER_ORIENTS, RANGEFINDER_TYPES } from "../../../lib/hardware";
import {
  FIXED_BAUD,
  freeRangePorts,
  LANDING_BITS,
  landingIsMask,
  planeLanding,
  rangeInstances,
  rangeIssues,
  rangeLink,
  rangePort,
  rangeSuffix,
  typesFor,
  usesAddress,
  type RangeIssue,
} from "../../../lib/rangefinder";
import { CAN_PROTOCOLS } from "../../../lib/dronecan";
import { BAUDS, boardPorts, fmtBaud, type PortName } from "../../../lib/serialPorts";
import { useMavPoll, useMessageRate } from "../../../lib/mavFields";
import { useApp, useVehicle } from "../../../lib/store";
import { ParamNumber, ParamSelect, ParamSeg, Row, SectionTitle, setParamBit, useParam } from "../../../components/ParamControls";
import { Lead } from "../common";
import { MetaParam, usePx4MetaLoaded } from "../px4/MetaParam";
import { namedOptions, Notice, Stat, StatStrip } from "./common";
import { isolate } from "../../../lib/bidi";

/** Write parameters to the vehicle, through the same questions as every other vehicle change. */
async function write(values: [string, number][], okKey = "params.saved") {
  if (values.length === 0) return;
  await guard({ kind: "params", count: values.length }, () => run(core.setParams(values), okKey, { name: values.map(([n]) => n).join(", "), value: values[0][1] }));
}

/** The names printed on the board for its serial ports, once the vehicle said which board it is. */
function usePortNames(on: boolean): PortName[] | null {
  const link = useApp((s) => s.linkUrl);
  const sysid = useApp((s) => s.t?.sysid);
  const [names, setNames] = useState<PortName[] | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    setNames(null);
    tools.boardInfo().then(
      (b) => live && setNames(boardPorts(b.board_name, b.board_id)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [on, link, sysid]);
  return names;
}

export function RangefinderPage() {
  const { t } = useTranslation();
  const px4 = useApp((s) => s.t?.firmware === "px4");
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const armed = useVehicle((v) => v.armed, false);
  const [n, setN] = useState(1);
  const pre = `RNGFND${rangeSuffix(n)}`;
  const type = useParam(`${pre}_TYPE`);
  const link = rangeLink(type);
  const names = usePortNames(!px4 && link === "serial");
  const [reading, setReading] = useState<{ cm: number; id: number }>({ cm: NaN, id: NaN });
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

  // The ones in use, and one more to add.
  const all = rangeInstances(params);
  const last = Math.max(1, ...all.filter((i) => (params[`RNGFND${rangeSuffix(i)}_TYPE`]?.value ?? 0) > 0));
  const shown = all.filter((i) => i <= last + 1);
  const port = rangePort(params, n);
  const issues = rangeIssues(params, n);
  // The rest of a sensor's settings only exist once its type is set and the list is read again.
  const unread = !!type && params[`${pre}_ORIENT`] === undefined;
  return (
    <div data-testid="rangefinder-page">
      <SectionTitle>{t("setup.pages.rangefinder")}</SectionTitle>
      <Lead>{t("hardware.range.lead")}</Lead>
      {shown.length > 1 && (
        <div className="px-3 pb-2">
          <div className="seg">
            {shown.map((i) => (
              <button key={i} data-on={n === i} onClick={() => setN(i)}>
                {t("hardware.range.n", { n: i })}
              </button>
            ))}
          </div>
        </div>
      )}
      {!!type && live}
      {!!type && issues.map((i) => <IssueNote key={i.id} issue={i} pre={pre} names={names} disabled={armed} />)}
      <ParamSelect name={`${pre}_TYPE`} label={t("hardware.type")} help={t("setup.rebootNeeded")} options={namedOptions(typesFor(RANGEFINDER_TYPES, fw, params, type))} disabled={armed} />
      {type === 0 && <Notice>{t("hardware.range.none")}</Notice>}
      {unread && (
        <Notice>
          {t("hardware.range.unread")}{" "}
          <button className="btn h-6 ms-1" onClick={() => void run(core.refreshParams())}>
            {t("hardware.range.read")}
          </button>
        </Notice>
      )}
      {link && (
        <Row label={t("hardware.range.link")} help={t(`hardware.range.linkHelp.${link}`)}>
          <span className="text-[12.5px]" data-testid="range-link">
            {link === "serial" ? (port === null ? t("hardware.range.linkName.serial") : isolate(portLabel(port, names))) : t(`hardware.range.linkName.${link}`)}
          </span>
        </Row>
      )}
      {link === "serial" && port !== null && !(type! in FIXED_BAUD) && (
        <ParamSelect name={`SERIAL${port}_BAUD`} label={t("hardware.range.baud")} help={t("hardware.range.baudHelp")} options={BAUDS.map(([v]) => ({ v, label: fmtBaud(v) }))} disabled={armed} />
      )}
      {!!type && !unread && (
        <>
          {usesAddress(type) && (
            <ParamNumber name={`${pre}_ADDR`} label={t(link === "dronecan" ? "hardware.range.sensorId" : "hardware.i2cAddr")} help={t("setup.rebootNeeded")} min={0} max={127} disabled={armed} />
          )}
          {link === "can" && <ParamNumber name={`${pre}_RECV_ID`} label={t("hardware.range.canId")} help={t("hardware.range.canIdHelp")} min={0} max={65535} disabled={armed} />}
          {(link === "analog" || link === "pwm" || link === "echo") && (
            <ParamNumber
              name={`${pre}_PIN`}
              label={t(link === "analog" ? "hardware.pin" : link === "echo" ? "hardware.range.echoPin" : "hardware.range.pwmPin")}
              help={t(link === "analog" ? "setup.rebootNeeded" : "hardware.range.gpioHelp")}
              min={-1}
              max={255}
              disabled={armed}
            />
          )}
          {(link === "pwm" || link === "echo") && (
            <ParamNumber name={`${pre}_STOP_PIN`} label={t(link === "echo" ? "hardware.range.triggerPin" : "hardware.range.stopPin")} help={t("hardware.range.gpioHelp")} min={-1} max={255} disabled={armed} />
          )}
          {link === "analog" && (
            <>
              <ParamSelect
                name={`${pre}_FUNCTION`}
                label={t("hardware.range.function")}
                options={[0, 1, 2].map((v) => ({ v, label: t(`hardware.range.functions.${v}`) }))}
                disabled={armed}
              />
              <ParamNumber name={`${pre}_SCALING`} label={t("hardware.range.scaling")} unit="m/V" step={0.1} min={0} max={100} disabled={armed} />
              <ParamNumber name={`${pre}_OFFSET`} label={t("hardware.range.offset")} unit="V" step={0.01} min={-5} max={5} disabled={armed} />
              <ParamSeg
                name={`${pre}_RMETRIC`}
                label={t("hardware.range.ratiometric")}
                help={t("hardware.range.ratiometricHelp")}
                options={[
                  { v: 1, label: t("setup.on") },
                  { v: 0, label: t("setup.off") },
                ]}
                disabled={armed}
              />
            </>
          )}
          <ParamSelect name={`${pre}_ORIENT`} label={t("hardware.range.orient")} options={RANGEFINDER_ORIENTS.map((v) => ({ v, label: t(`hardware.orient.${v}`) }))} disabled={armed} />
          {/* The 4.6 names, in cm; 4.7 has them in metres and reads the same here. */}
          <ParamNumber name={`${pre}_MIN_CM`} label={t("hardware.range.min")} unit="m" scale={0.01} step={0.05} min={0} max={100} disabled={armed} />
          <ParamNumber name={`${pre}_MAX_CM`} label={t("hardware.range.max")} help={t("hardware.range.maxHelp")} unit="m" scale={0.01} step={1} min={0} max={1000} disabled={armed} />
          <ParamNumber name={`${pre}_GNDCLEAR`} label={t("hardware.range.ground")} help={t("hardware.range.groundHelp")} unit="m" scale={0.01} step={0.01} min={0} max={2.5} disabled={armed} />
        </>
      )}
      <PlaneLanding disabled={armed} />
    </div>
  );
}

const portLabel = (port: number, names: PortName[] | null) => {
  const c = names?.[port]?.connector;
  return c ? `SERIAL${port} (${c})` : `SERIAL${port}`;
};

/** One thing that stops the sensor, and the button that puts it right. */
function IssueNote({ issue, pre, names, disabled }: { issue: RangeIssue; pre: string; names: PortName[] | null; disabled: boolean }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const [pick, setPick] = useState(-1);
  const free = issue.id === "noPort" ? freeRangePorts(params) : [];
  const chosen = free.includes(pick) ? pick : -1;
  const go = (page: "serial" | "can") => useApp.getState().set({ setupPage: page });
  return (
    <Notice tone="warn">
      <span data-testid={`range-issue-${issue.id}`}>
        {t(`hardware.range.issue.${issue.id}`, issue.id === "noCan" ? { protocol: CAN_PROTOCOLS.find(([v]) => v === issue.protocol)?.[1] ?? issue.protocol } : issue.id === "noAddress" ? { addr: issue.use } : {})}
      </span>
      {issue.id === "noPort" && (
        <span className="flex flex-wrap items-center gap-2 pt-1.5">
          {free.length > 0 && (
            <>
              <select className="input h-6 text-[11.5px]" aria-label={t("hardware.range.pickPort")} disabled={disabled} value={chosen} onChange={(e) => setPick(Number(e.target.value))}>
                <option value={-1}>{t("hardware.range.pickPort")}</option>
                {free.map((p) => (
                  <option key={p} value={p}>
                    {portLabel(p, names)}
                  </option>
                ))}
              </select>
              <button className="btn h-6" disabled={disabled || chosen < 0} onClick={() => void write([[`SERIAL${chosen}_PROTOCOL`, 9]])}>
                {t("hardware.range.usePort")}
              </button>
            </>
          )}
          <button className="btn h-6" onClick={() => go("serial")}>
            {t("hardware.range.toSerial")}
          </button>
        </span>
      )}
      {issue.id === "noCan" && (
        <span className="flex pt-1.5">
          <button className="btn h-6" onClick={() => go("can")}>
            {t("hardware.range.toCan")}
          </button>
        </span>
      )}
      {issue.id === "noAddress" && (
        <span className="flex pt-1.5">
          <button className="btn h-6" disabled={disabled} onClick={() => void write([[`${pre}_ADDR`, issue.use]])}>
            {t("hardware.range.useAddress", { addr: issue.use })}
          </button>
        </span>
      )}
    </Notice>
  );
}

/** ArduPlane: a rangefinder does nothing for landing until RNGFND_LANDING is on. */
function PlaneLanding({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const use = params.RNGFND_LANDING?.value;
  const state = planeLanding(params);
  const quad = (params.Q_ENABLE?.value ?? 0) > 0;
  if (use === undefined || state === null) return null;
  const mask = landingIsMask(params);
  const flip = (bit: number, on: boolean) => void guard({ kind: "params", count: 1 }, () => setParamBit("RNGFND_LANDING", bit, on));
  return (
    <div data-testid="range-landing">
      <SectionTitle>{t("hardware.range.landing.title")}</SectionTitle>
      <Lead>{t("hardware.range.landing.lead")}</Lead>
      {state === "off" && <Notice>{t("hardware.range.landing.off")}</Notice>}
      {state === "orient" && <Notice tone="warn">{t("hardware.range.landing.wrongWay")}</Notice>}
      {mask ? (
        <Row label={t("hardware.range.landing.use")} name="RNGFND_LANDING">
          <div className="flex flex-col gap-1 text-[12px]">
            {LANDING_BITS.map((b) => (
              <label key={b.key} className="flex items-center gap-1.5">
                <input type="checkbox" checked={hasBit(use, b.bit)} disabled={disabled || (b.bit !== 0 && hasBit(use, 0))} onChange={(e) => flip(b.bit, e.target.checked)} />
                {t(`hardware.range.landing.bit.${b.key}`)}
              </label>
            ))}
          </div>
        </Row>
      ) : (
        <ParamSeg
          name="RNGFND_LANDING"
          label={t("hardware.range.landing.use")}
          options={[
            { v: 1, label: t("setup.on") },
            { v: 0, label: t("setup.off") },
          ]}
          disabled={disabled}
        />
      )}
      {/* Only tailsitters land on a sensor that points back. */}
      {(quad || state === "orient") && (
        <ParamSelect
          name="RNGFND_LND_ORNT"
          label={t("hardware.range.landing.orient")}
          options={[25, 4].map((v) => ({ v, label: t(`hardware.orient.${v}`) }))}
          disabled={disabled}
        />
      )}
      <ParamNumber name="RNGFND_LND_DIST" label={t("hardware.range.landing.dist")} help={t("hardware.range.landing.distHelp")} unit="m" step={5} min={0} max={500} disabled={disabled} />
    </div>
  );
}

// -------------------------------------------------------------------- PX4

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
