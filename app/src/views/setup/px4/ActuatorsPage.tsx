// PX4 actuators: rotor geometry, output mapping with live values, motor test
// through PX4's actuator test, and ESC calibration.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { OctagonX } from "lucide-react";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { useApp, useVehicle } from "../../../lib/store";
import { rotorLayout, usePx4Meta } from "../../../lib/px4";
import { Row, SectionTitle, useParam } from "../../../components/ParamControls";
import { FrameDiagram, FrameLegend } from "../FrameDiagram";
import { PropsOff, propsOffSoFar } from "../MotorsPage";
import { MotorList, MotorThrottle } from "../MotorList";
import { Lead, Step, useLiveFrame } from "../common";
import { MetaParam, usePx4MetaLoaded } from "./MetaParam";
import { usePx4EscCal } from "./SensorPages";
import { cancelCalibration } from "../../../lib/calCancel";
import { useMotorStage } from "../../../lib/motorStage";
import { burstOnVehicle, stopThenRelease } from "../../../lib/setupVehicle";
import { px4MotorCount, px4OutputList, px4TimerGroups, pwmPrefix } from "../../../lib/px4Outputs";

/** PX4 output function numbers (PWM_MAIN_FUNCn): motors are 101..112. */
const MOTOR1 = 101;

export function Px4ActuatorsPage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  const params = useApp((s) => s.params);
  const mainLabels = usePx4Meta((s) => s.params?.PWM_MAIN_FUNC1?.v);
  const meta = usePx4Meta((s) => s.params);
  // Every output group the board has: MAIN, AUX (FMU outputs on boards with an
  // I/O processor), CAN ESCs and servos and so on. Live values are MAIN only.
  const allOutputs = px4OutputList(params);
  const armed = useVehicle((v) => v.armed, false);
  const layout = rotorLayout(params);
  const motors = px4MotorCount(params, layout?.length ?? 4);
  // Rotor positions and directions exist only for rotor mixers (not rovers).
  const rotorRows = params.CA_ROTOR_COUNT !== undefined ? Math.min(motors, 12) : 0;
  // Planes and VTOLs: ailerons, elevons, rudder... (PX4 numbers them from 0, as servo 1..8).
  const surfaces = Math.max(0, Math.min(8, params.CA_SV_CS_COUNT?.value ?? 0));
  const [safe, setSafe] = useState(propsOffSoFar);
  const [throttle, setThrottle] = useState(10);
  const [active, setActive] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const canSpin = safe && !armed;
  const [spun, setSpun] = useState<ReadonlySet<number>>(new Set());
  const beside = useMotorStage((s) => s.beside);

  // Which output drives each motor (from PWM_MAIN_FUNCn), for the live view.
  const outputs = Array.from({ length: 16 }, (_, i) => i + 1).filter((n) => params[`PWM_MAIN_FUNC${n}`] !== undefined);
  const outOfMotor = (m: number) => outputs.find((n) => params[`PWM_MAIN_FUNC${n}`]?.value === MOTOR1 + m - 1) ?? 0;

  const bars = useRef<Record<number, HTMLDivElement | null>>({});
  const vals = useRef<Record<number, HTMLSpanElement | null>>({});
  const circles = useRef<Record<number, SVGCircleElement | null>>({});
  const levels = useRef<Record<number, HTMLDivElement | null>>({});
  useLiveFrame((tel) => {
    for (const n of outputs) {
      const v = tel.servo?.[n - 1] ?? 0;
      const b = bars.current[n];
      if (b) b.style.width = `${Math.max(0, Math.min(100, (v - 800) / 14))}%`;
      const el = vals.current[n];
      if (el) el.textContent = v ? String(v) : "–";
    }
    for (let m = 1; m <= motors; m++) {
      const c = circles.current[m];
      const out = outOfMotor(m);
      const v = out ? tel.servo?.[out - 1] ?? 0 : 0;
      const l = levels.current[m];
      if (l) l.style.width = `${Math.max(0, Math.min(100, (v - 1000) / 10))}%`;
      if (c) {
        const on = v > 1050;
        c.style.fill = on ? "var(--primary)" : "";
        c.style.fillOpacity = on ? String(Math.min(1, (v - 1000) / 600) * 0.8 + 0.2) : "";
      }
    }
  });
  useEffect(() => () => clearTimeout(timer.current), []);

  // PX4 stops each test after at most 3 s; holding a motor repeats it.
  // Leaving the page stops the outputs while the drone is still held, then lets it go.
  const count = useRef(motors);
  count.current = motors;
  const surfaceCount = useRef(0);
  surfaceCount.current = surfaces;
  useEffect(
    () => () =>
      stopThenRelease("actuators", async () => {
        await core.actuatorTestStop(count.current).catch(() => {});
        // A tested control surface stays out until its test ends: end it too.
        if (surfaceCount.current > 0) await core.actuatorTestRelease(surfaceFunctions(surfaceCount.current));
      }),
    [],
  );
  const spin = async (m: number) => {
    if (!canSpin) return;
    if (!(await burstOnVehicle("actuators"))) return;
    setActive(m);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setActive(null), 2000);
    // Ticked off only when the vehicle took the command.
    if (await run(core.actuatorTest(m, throttle / 100, 2).then(() => true))) setSpun((was) => new Set([...was, m]));
  };
  const stop = () => {
    clearTimeout(timer.current);
    setActive(null);
    void run(core.actuatorTestStop(motors));
  };
  // The 3D drone beside the page shows the motor, and a click on one of its motors spins it.
  const spinRef = useRef(spin);
  spinRef.current = spin;
  useEffect(() => useMotorStage.setState({ active, spin: canSpin ? (n) => void spinRef.current(n) : null }), [active, canSpin]);
  useEffect(() => () => useMotorStage.setState({ active: null, spin: null }), []);

  return (
    <div>
      <SectionTitle>{t("setup.motors.title")}</SectionTitle>
      <Lead>{t("setup.px4.act.lead")}</Lead>
      <PropsOff onChange={setSafe} />
      {armed && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
      {beside ? (
        <>
          <MotorList
            tests={Array.from({ length: motors }, (_, i) => i + 1)}
            layout={layout}
            outOf={(m) => outOfMotor(m) || undefined}
            numbered
            active={active}
            spun={spun}
            onSpin={canSpin ? (m) => void spin(m) : null}
            barRef={(m, el) => {
              levels.current[m] = el;
            }}
          />
          <MotorThrottle value={throttle} max={40} onChange={setThrottle} />
          <p className="mx-3 mt-2 text-[11px] text-dim">{t("setup.px4.act.testHelp")}</p>
          <button className="btn btn-danger mt-3 h-11 w-full justify-center text-[14px] font-semibold gap-2" onClick={stop}>
            <OctagonX size={17} /> {t("setup.motors.stop")}
          </button>
        </>
      ) : (
        <div className="mx-3 mt-2 rounded-lg border border-line bg-panel p-3 flex gap-4">
          <div className="shrink-0 flex flex-col items-center gap-1">
            {layout ? (
              <FrameDiagram
                layout={layout}
                size={190}
                numbered
                active={active}
                onMotor={canSpin ? spin : undefined}
                outputRefs={(m, el) => {
                  circles.current[m] = el;
                }}
              />
            ) : (
              <p className="w-[190px] text-[11px] text-dim">{t("setup.frame.noDiagram")}</p>
            )}
            <FrameLegend />
          </div>
          <div className="flex-1 min-w-0 flex flex-col gap-2">
            <label className="text-[11px] text-dim">
              {t("setup.motors.throttle")} <b className="text-fg num">{throttle}%</b>
              <input
                type="range"
                min={1}
                max={40}
                value={throttle}
                onChange={(e) => setThrottle(Number(e.target.value))}
                className="w-full accent-(--primary)"
              />
            </label>
            <div className="grid grid-cols-4 gap-1">
              {Array.from({ length: motors }, (_, i) => i + 1).map((m) => (
                <button
                  key={m}
                  className={`btn h-8 font-semibold ${active === m ? "btn-primary" : ""}`}
                  disabled={!canSpin}
                  onClick={() => spin(m)}
                  title={outOfMotor(m) ? t("setup.motors.output", { n: outOfMotor(m) }) : undefined}
                >
                  {t("setup.motors.motor", { m })}
                </button>
              ))}
            </div>
            <button className="btn btn-ghost self-start text-bad" onClick={stop}>
              {t("setup.motors.stop")}
            </button>
            <p className="text-[10.5px] text-dim">{t("setup.px4.act.testHelp")}</p>
          </div>
        </div>
      )}

      {/* Output functions and rotor geometry change the mixer at once: moving a
          motor's output or its position in flight loses that motor. Like the
          stick mapping on the Radio page, they wait until the vehicle is disarmed. */}
      <fieldset disabled={armed} className="min-w-0">
      {surfaces > 0 && <SurfaceTest count={surfaces} canMove={!armed} />}

      <SectionTitle>{t("setup.px4.act.outputs")}</SectionTitle>
      {armed && <p className="px-3 pb-1 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
      <div className="mx-3 rounded-lg border border-line">
        <div className="grid grid-cols-[52px_1fr_110px_42px] gap-2 px-2 py-1 text-[10px] text-dim border-b border-line">
          <span>{t("setup.px4.act.output")}</span>
          <span>{t("setup.px4.act.function")}</span>
          <span>{t("setup.px4.act.live")}</span>
          <span className="text-end">µs</span>
        </div>
        {allOutputs.length === 0 && <p className="px-2 py-1.5 text-[11.5px] text-dim">{t("setup.px4.act.noOutputs")}</p>}
        {allOutputs.map(({ param: name, group, n }) => {
          const v = params[name]!.value;
          const main = group === "MAIN";
          const funcLabels = meta?.[name]?.v ?? mainLabels;
          return (
            <div key={name} className="grid grid-cols-[52px_1fr_110px_42px] gap-2 items-center px-2 h-[26px] border-b border-line/40 last:border-0">
              <span className="text-[11px] num text-muted truncate" title={`${group} ${n}`}>
                {group} {n}
              </span>
              <select className="input h-[22px] pe-6 text-[11.5px]" value={v} onChange={(e) => run(core.setParam(name, Number(e.target.value)))}>
                {funcLabels ? (
                  <>
                    {!funcLabels[String(v)] && <option value={v}>{v}</option>}
                    {Object.entries(funcLabels).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </>
                ) : (
                  <option value={v}>{v}</option>
                )}
              </select>
              <div className="relative h-2 rounded-xs bg-raised overflow-hidden">
                <div
                  ref={(el) => {
                    if (main) bars.current[n] = el;
                  }}
                  className={`absolute inset-y-0 start-0 ${v >= MOTOR1 && v < MOTOR1 + 12 ? "bg-primary" : "bg-muted"}`}
                />
              </div>
              <span
                ref={(el) => {
                  if (main) vals.current[n] = el;
                }}
                className="text-[11px] num text-end"
              >
                –
              </span>
            </div>
          );
        })}
      </div>

      <SectionTitle>{t("setup.px4.act.geometry")}</SectionTitle>
      <MetaParam name="CA_AIRFRAME" label={t("setup.px4.mixer")} />
      <MetaParam name="CA_ROTOR_COUNT" label={t("setup.px4.act.rotorCount")} />
      {Array.from({ length: rotorRows }, (_, i) => (
        <div key={i} className="grid grid-cols-3 border-b border-line/60">
          <div className="col-span-3 px-3 pt-1 text-[10.5px] text-dim">{t("setup.motors.motor", { m: i + 1 })}</div>
          <MetaParam name={`CA_ROTOR${i}_PX`} label={t("setup.px4.act.posX")} />
          <MetaParam name={`CA_ROTOR${i}_PY`} label={t("setup.px4.act.posY")} />
          <Direction name={`CA_ROTOR${i}_KM`} />
        </div>
      ))}
      {params.CA_SV_CS_COUNT !== undefined && <MetaParam name="CA_SV_CS_COUNT" label={t("setup.px4.act.surfaces")} />}
      {Array.from({ length: surfaces }, (_, i) => (
        <MetaParam key={i} name={`CA_SV_CS${i}_TYPE`} label={t("setup.px4.act.surface", { n: i + 1 })} />
      ))}
      </fieldset>
    </div>
  );
}

/** Spin direction from the rotor's moment coefficient: negative is clockwise. */
function Direction({ name }: { name: string }) {
  const { t } = useTranslation();
  const km = useParam(name);
  if (km === undefined) return null;
  const cw = km < 0;
  const mag = Math.abs(km) || 0.05;
  return (
    <Row label={t("setup.px4.act.direction")} name={name}>
      <div className="seg">
        <button data-on={!cw} onClick={() => cw && run(core.setParam(name, mag))}>
          {t("setup.frame.ccw")}
        </button>
        <button data-on={cw} onClick={() => !cw && run(core.setParam(name, -mag))}>
          {t("setup.frame.cw")}
        </button>
      </div>
    </Row>
  );
}

export function Px4EscPage() {
  usePx4MetaLoaded();
  const { cal, mine, running, step, armed, start, t } = usePx4EscCal();
  const [safe, setSafe] = useState(propsOffSoFar);
  const params = useApp((s) => s.params);
  // Motor outputs on the PWM groups (MAIN, and AUX on boards with an I/O processor).
  const outputs = px4OutputList(params).flatMap(({ param, group, n }) => {
    const pre = pwmPrefix(group);
    const f = params[param]?.value ?? 0;
    return pre && params[`${pre}MIN${n}`] !== undefined && f >= MOTOR1 && f < MOTOR1 + 12 ? [{ pre, group, n }] : [];
  });
  // Protocol timer groups the board really has: MAIN, and AUX (the DShot-capable
  // FMU outputs) on boards with an I/O processor. SITL has none.
  const timers = px4TimerGroups(params);
  const mixed = new Set(timers.map((x) => x.group)).size > 1;
  return (
    <div>
      {timers.length > 0 && (
        <>
          <SectionTitle>{t("setup.esc.protocol")}</SectionTitle>
          {timers.map(({ group, n }) => (
            <MetaParam key={group + n} name={`PWM_${group}_TIM${n}`} like="PWM_MAIN_TIM0" label={`${mixed ? `${group} · ` : ""}${t("setup.px4.esc.protocolGroup", { n: n + 1 })}`} />
          ))}
        </>
      )}

      <SectionTitle>{t("setup.esc.title")}</SectionTitle>
      <Lead>{t("setup.px4.esc.lead")}</Lead>
      <PropsOff onChange={setSafe} />
      <div className="mx-3 mt-2 rounded-lg border border-line p-3">
        <ol>
          <Step n={1} state={step > 1 ? "done" : step === 1 ? "now" : "todo"}>
            {t("setup.px4.esc.step1")}
          </Step>
          <Step n={2} state={step > 2 ? "done" : step === 2 ? "now" : "todo"}>
            {t("setup.px4.esc.step2")}
          </Step>
          <Step n={3} state={mine && cal.status === "done" ? "done" : step === 3 ? "now" : "todo"}>
            {t("setup.px4.esc.step3")}
          </Step>
        </ol>
        <div className="flex items-center gap-2 mt-2">
          {running ? (
            <button className="btn btn-ghost" onClick={() => void cancelCalibration()}>
              {t("common.cancel")}
            </button>
          ) : (
            <button className="btn btn-primary" disabled={!safe || armed} onClick={start}>
              {t("setup.px4.esc.start")}
            </button>
          )}
          {mine && cal.status === "done" && <span className="text-[11.5px] text-ok">✓ {t("setup.px4.esc.done")}</span>}
          {mine && cal.status === "failed" && <span className="text-[11.5px] text-bad">{cal.note || t("setup.accel.failed")}</span>}
        </div>
        <p className="text-[10.5px] text-dim mt-2">{t("setup.esc.dshot")}</p>
      </div>

      {outputs.length > 0 && <SectionTitle>{t("setup.px4.esc.range")}</SectionTitle>}
      {outputs.map(({ pre, group, n }) => (
        <div key={pre + n} className="grid grid-cols-3 border-b border-line/60">
          <div className="col-span-3 px-3 pt-1 text-[10.5px] text-dim">
            {group} {n}
          </div>
          <MetaParam name={`${pre}MIN${n}`} label={t("setup.esc.pwmMin")} />
          <MetaParam name={`${pre}MAX${n}`} label={t("setup.esc.pwmMax")} />
          <MetaParam name={`${pre}DIS${n}`} label={t("setup.px4.esc.disarmed")} />
        </div>
      ))}
    </div>
  );
}

/** PX4 output function of Servo 1 (MAV_CMD_ACTUATOR_TEST); servo n is 32 + n. */
const SERVO1 = 33;
/** How long PX4 holds a tested surface before putting it back. */
const TEST_SECONDS = 3;
/** The actuator-test functions of the first `n` control surfaces. */
const surfaceFunctions = (n: number) => Array.from({ length: n }, (_, i) => SERVO1 + i);

/**
 * Move each control surface through PX4's actuator test, to check that it
 * moves and moves the right way. PX4 puts the surface back after the test's
 * timeout; letting go or Center sends it back at once.
 */
function SurfaceTest({ count, canMove }: { count: number; canMove: boolean }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const types = usePx4Meta((s) => s.params?.CA_SV_CS0_TYPE?.v);
  const [pos, setPos] = useState<Record<number, number>>({});
  const timers = useRef<Record<number, ReturnType<typeof setTimeout>>>({});
  useEffect(() => () => Object.values(timers.current).forEach(clearTimeout), []);
  const send = async (i: number, v: number) => {
    if (!canMove || !(await burstOnVehicle("actuators"))) return;
    void run(core.actuatorTest(SERVO1 + i, v / 100, TEST_SECONDS));
    // PX4 puts the surface back when the test ends; so does the slider.
    clearTimeout(timers.current[i]);
    timers.current[i] = setTimeout(() => setPos((p) => ({ ...p, [i]: 0 })), TEST_SECONDS * 1000);
  };
  const center = (i: number) => {
    clearTimeout(timers.current[i]);
    setPos((p) => ({ ...p, [i]: 0 }));
    void run(core.actuatorTestRelease([SERVO1 + i]));
  };
  return (
    <>
      <SectionTitle>{t("setup.px4.act.surfaces")}</SectionTitle>
      <Lead>{t("setup.px4.act.surfaceLead")}</Lead>
      <div className="mx-3 rounded-lg border border-line">
        {Array.from({ length: count }, (_, i) => {
          const type = params[`CA_SV_CS${i}_TYPE`]?.value;
          const name = (type !== undefined && types?.[String(type)]) || t("setup.px4.act.surface", { n: i + 1 });
          const v = pos[i] ?? 0;
          return (
            <div key={i} className="grid grid-cols-[150px_1fr_44px_auto] gap-2 items-center px-2 h-[30px] border-b border-line/40 last:border-0">
              <span className="text-[11.5px] truncate" title={`Servo ${i + 1}`}>
                {name}
              </span>
              <input
                type="range"
                min={-100}
                max={100}
                step={5}
                value={v}
                disabled={!canMove}
                aria-label={name}
                onChange={(e) => setPos((p) => ({ ...p, [i]: Number(e.target.value) }))}
                onPointerUp={() => void send(i, v)}
                onKeyUp={() => void send(i, v)}
                className="w-full accent-(--primary)"
              />
              <span className="text-[11px] num text-end">{v}%</span>
              <button className="btn btn-ghost h-6 px-2 text-[11px]" disabled={!canMove} onClick={() => center(i)}>
                {t("setup.px4.act.center")}
              </button>
            </div>
          );
        })}
      </div>
    </>
  );
}
