// Motor test and ESC calibration. Both spin motors, so both sit behind a
// "propellers removed" check and only work while disarmed.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { OctagonX } from "lucide-react";
import { core, isCoreError } from "../../lib/core";
import { run } from "../../lib/actions";
import { frameLayout, motorLetter, motorTestCount, motorTestSteps, turnedBy } from "../../lib/calibration";
import { motorChannels } from "../../lib/droneModel";
import { useApp, useVehicle } from "../../lib/store";
import { ParamNumber, ParamSelect, SectionTitle } from "../../components/ParamControls";
import { SlideToConfirm } from "../../components/SlideToConfirm";
import { ConfirmButton } from "../../components/VehicleActions";
import { FrameDiagram, FrameLegend } from "./FrameDiagram";
import { MotorList, MotorThrottle } from "./MotorList";
import { Lead, Step, useLiveFrame } from "./common";
import { beginOnVehicle, burstOnVehicle, stopThenRelease } from "../../lib/setupVehicle";
import { usePendingFrameReboot } from "../../components/FrameRebootNotice";
import { escCalKind, escIssues, isDigitalPwmType, motorPrefix } from "../../lib/planeSetup";
import { onlyFrameParams } from "../../lib/frameReboot";
import { docFor, loadArduPilotDocs, useParamDocs, valueList } from "../../lib/paramDocs";
import { useMotorStage } from "../../lib/motorStage";
import { UgvMotorTest } from "./UgvMotorTest";

/** Shared for the session: confirming once covers both pages. Lifting a
 *  rover's wheels is its own confirmation: it says nothing about propellers. */
type SafeKind = "props" | "wheels";
const confirmed: Record<SafeKind, boolean> = { props: false, wheels: false };
export const propsOffSoFar = (kind: SafeKind = "props") => confirmed[kind];

export function PropsOff({ onChange, wheels }: { onChange: (v: boolean) => void; wheels?: boolean }) {
  const { t } = useTranslation();
  const kind: SafeKind = wheels ? "wheels" : "props";
  const [on, setOn] = useState(() => propsOffSoFar(kind));
  return (
    <label className={`mx-3 flex items-center gap-2 rounded-md border px-3 py-2 text-[12px] ${on ? "border-line" : "border-warn/60 bg-warn/10"}`}>
      <input
        type="checkbox"
        checked={on}
        onChange={(e) => {
          confirmed[kind] = e.target.checked;
          setOn(e.target.checked);
          onChange(e.target.checked);
        }}
      />
      <span>
        <b>{t(wheels ? "setup.motors.wheelsOff" : "setup.motors.propsOff")}</b>{" "}
        <span className="text-muted">{t(wheels ? "setup.motors.wheelsOffHelp" : "setup.motors.propsOffHelp")}</span>
      </span>
    </label>
  );
}

export function MotorTestPage() {
  const kind = useApp((s) => s.profile?.kind);
  // ArduRover and boats have their own motor test (throttle, steering, left and right).
  if (kind?.firmware === "ardupilot" && (kind.class === "rover" || kind.class === "boat")) return <UgvMotorTest key={kind.class} boat={kind.class === "boat"} />;
  return <MultirotorMotorTest />;
}

function MultirotorMotorTest() {
  const { t } = useTranslation();
  // A QuadPlane's lift motors use Q_FRAME_CLASS / Q_FRAME_TYPE.
  const fc = useApp((s) => (s.params.FRAME_CLASS ?? s.params.Q_FRAME_CLASS)?.value ?? 1);
  const ft = useApp((s) => (s.params.FRAME_TYPE ?? s.params.Q_FRAME_TYPE)?.value ?? 1);
  const armed = useVehicle((v) => v.armed, false);
  // Motor numbers are the multicopter layout's: on a rover motor 1 is the
  // throttle, and plain ArduPlane has no motor test. The core refuses others.
  const kind = useApp((s) => s.profile?.kind);
  const multirotor = kind?.firmware === "ardupilot" && (kind.class === "copter" || (kind.class === "plane" && kind.vtol === "yes"));
  const [safe, setSafe] = useState(confirmed.props);
  const [throttle, setThrottle] = useState(7);
  const [secs, setSecs] = useState(2);
  const [active, setActive] = useState<number | null>(null);
  const [spun, setSpun] = useState<ReadonlySet<number>>(new Set());
  const beside = useMotorStage((s) => s.beside);
  // Follows a running test: which motor is lit, and when it ends.
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const clearSteps = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  };
  // The multicopter layouts mean nothing on a rover, boat or sub (FRAME_CLASS 1 is a Rover there).
  const layout = multirotor ? frameLayout(fc, ft) : null;
  // A tricopter's third test is its tail servo, not a motor.
  const tests = layout ? layout.map((m) => m.test).sort((a, b) => a - b) : Array.from({ length: motorTestCount(fc) }, (_, i) => i + 1);
  const count = Math.max(...tests);
  // A new QuadPlane frame isn't built until a reboot: the test would spin the old frame's motors.
  const pendingBoot = usePendingFrameReboot();
  const frameWaits = pendingBoot.length > 0;
  // The test itself counts as armed: that is no reason to ask for disarming.
  const [testing, setTesting] = useState(false);
  const calm = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const canSpin = safe && !armed && multirotor && !frameWaits;

  // Live output per motor, by test letter.
  // Without a known layout the output behind each test letter is unknown
  // (Betaflight X's motor A is output 2): show neither a number nor a bar then.
  // A QuadPlane's lift motors are on outputs 5 to 8: where SERVOn_FUNCTION says, not motor 1 on output 1.
  const params = useApp((s) => s.params);
  const channels = useMemo(() => motorChannels(layout ?? [], params, "ardupilot"), [layout, params]);
  const outOf = (test: number) => channels.get(test);
  const bars = useRef<Record<number, HTMLDivElement | null>>({});
  const circles = useRef<Record<number, SVGCircleElement | null>>({});
  useLiveFrame((tel) => {
    for (const test of tests) {
      const out = outOf(test);
      const v = out === undefined ? 0 : (tel.servo?.[out - 1] ?? 0);
      const b = bars.current[test];
      if (b) b.style.width = `${Math.max(0, Math.min(100, (v - 1000) / 10))}%`;
      const c = circles.current[test];
      if (c) {
        const on = v > 1050;
        c.style.fill = on ? "var(--primary)" : "";
        c.style.fillOpacity = on ? String(Math.min(1, (v - 1000) / 600) * 0.8 + 0.2) : "";
      }
    }
  });
  useEffect(
    () => () => {
      clearSteps();
      clearTimeout(calm.current);
    },
    [],
  );

  // Asked once (naming the drone, two or more connected), then held while you test.
  // Leaving the page stops the motors first, while the drone is still held, so
  // the stop can't go to another drone; only then is it let go.
  const motors = useRef(count);
  motors.current = count;
  useEffect(() => () => stopThenRelease("motorTest", () => core.motorTestStop(motors.current)), []);
  const spin = async (test: number, n = 1) => {
    if (!canSpin) return;
    const steps = motorTestSteps(test, secs, n);
    const ms = steps[steps.length - 1].at;
    if (!(await burstOnVehicle("motorTest", Math.max(30000, ms + 5000)))) return;
    clearSteps();
    setActive(test);
    setTesting(true);
    clearTimeout(calm.current);
    calm.current = setTimeout(() => setTesting(false), ms + 3000);
    // Ticked off as each one turns, once the vehicle has taken the command:
    // stopping "all in order" halfway leaves the others open.
    let taken = false;
    let at = 0;
    const tick = () => taken && setSpun((was) => new Set([...was, ...turnedBy(steps, at)]));
    const mine = steps.slice(1).map((s) =>
      setTimeout(() => {
        setActive(s.motor);
        at = s.at;
        tick();
      }, s.at),
    );
    timers.current = mine;
    let refused = false;
    const sent = core.motorTest(test, throttle, secs, n).then(
      () => true,
      (e) => {
        // Without an answer it may be running all the same.
        refused = !(isCoreError(e) && e.code === "timeout");
        throw e;
      },
    );
    if (await run(sent)) {
      taken = true;
      tick();
    } else if (refused && timers.current === mine) {
      clearSteps();
      setActive(null);
    }
  };
  const stop = () => {
    clearSteps();
    setActive(null);
    void run(core.motorTestStop(count));
  };
  // The 3D drone beside the page shows the motor, and a click on one of its motors spins it.
  const spinRef = useRef(spin);
  spinRef.current = spin;
  useEffect(() => useMotorStage.setState({ active, spin: canSpin ? (n) => void spinRef.current(n) : null }), [active, canSpin]);
  useEffect(() => () => useMotorStage.setState({ active: null, spin: null }), []);

  const duration = (
    <>
      {t("setup.motors.duration")}
      <div className="seg">
        {[1, 2, 3, 5].map((s) => (
          <button key={s} data-on={secs === s} onClick={() => setSecs(s)}>
            {s} s
          </button>
        ))}
      </div>
    </>
  );

  return (
    <div>
      <SectionTitle>{t("setup.motors.title")}</SectionTitle>
      <Lead>{t("setup.motors.lead")}</Lead>
      <PropsOff onChange={setSafe} />
      {armed && !testing && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
      {kind && !multirotor && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.motors.notMultirotor")}</p>}
      {frameWaits && <p className="px-3 pt-2 text-[11px] text-warn">{t(onlyFrameParams(pendingBoot) ? "setup.motors.frameReboot" : "setup.motors.bootReboot", { params: pendingBoot.join(", ") })}</p>}
      {beside ? (
        <>
          <MotorList
            tests={tests}
            layout={layout}
            outOf={outOf}
            active={active}
            spun={spun}
            onSpin={canSpin ? (n) => void spin(n) : null}
            barRef={(n, el) => {
              bars.current[n] = el;
            }}
          />
          <MotorThrottle value={throttle} max={30} onChange={setThrottle} />
          <div className="mx-3 mt-3 flex flex-wrap items-center gap-2 text-[12px] text-muted">
            {duration}
            <button className="btn h-8 ms-auto" disabled={!canSpin} onClick={() => spin(1, count)}>
              {t("setup.motors.sequence")}
            </button>
          </div>
          <button className="btn btn-danger mt-4 h-11 w-full justify-center text-[14px] font-semibold gap-2" onClick={stop}>
            <OctagonX size={17} /> {t("setup.motors.stop")}
          </button>
        </>
      ) : (
        <>
          <div className="mx-3 mt-2 rounded-lg border border-line bg-panel p-3 flex gap-4">
            <div className="shrink-0 flex flex-col items-center gap-1">
              {layout ? (
                <FrameDiagram
                  layout={layout}
                  size={190}
                  active={active}
                  outOf={outOf}
                  onMotor={canSpin ? (m) => spin(m) : undefined}
                  outputRefs={(test, el) => {
                    circles.current[test] = el;
                  }}
                />
              ) : (
                <p className="w-[190px] text-[11px] text-dim">{t("setup.frame.noDiagram")}</p>
              )}
            </div>
            <div className="flex-1 min-w-0 flex flex-col gap-2">
              <label className="text-[11px] text-dim">
                {t("setup.motors.throttle")} <b className="text-fg num">{throttle}%</b>
                <input
                  type="range"
                  min={1}
                  max={30}
                  value={throttle}
                  onChange={(e) => setThrottle(Number(e.target.value))}
                  className="w-full accent-(--primary)"
                />
              </label>
              <div className="flex items-center gap-2 text-[11px] text-dim">{duration}</div>
              <div className="grid grid-cols-4 gap-1">
                {tests.map((n) => (
                  <button
                    key={n}
                    className={`btn h-8 font-semibold ${active === n ? "btn-primary" : ""}`}
                    disabled={!canSpin}
                    onClick={() => spin(n)}
                    title={outOf(n) === undefined ? undefined : t("setup.motors.output", { n: outOf(n) })}
                  >
                    {t("setup.motors.motor", { m: motorLetter(n) })}
                  </button>
                ))}
              </div>
              <div className="flex gap-1">
                <button className="btn flex-1" disabled={!canSpin} onClick={() => spin(1, count)}>
                  {t("setup.motors.sequence")}
                </button>
                <button className="btn btn-danger flex-1" onClick={stop}>
                  {t("setup.motors.stop")}
                </button>
              </div>
            </div>
          </div>
          <div className="mx-3 mt-2">
            {tests.map((n) => (
              <div key={n} className="grid grid-cols-[72px_1fr] items-center gap-2 h-[18px]">
                <span className="text-[11px] text-dim num whitespace-nowrap">
                  {motorLetter(n)}
                  {outOf(n) !== undefined && <> · {t("setup.motors.out", { n: outOf(n) })}</>}
                </span>
                <div className="h-2 rounded-xs bg-raised overflow-hidden">
                  <div
                    ref={(el) => {
                      bars.current[n] = el;
                    }}
                    className="h-full bg-primary"
                    style={{ width: 0 }}
                  />
                </div>
              </div>
            ))}
          </div>
          {layout && (
            <div className="px-3 pt-2">
              <FrameLegend />
            </div>
          )}
        </>
      )}
    </div>
  );
}

const PWM_TYPES = [0, 1, 2, 3, 4, 5, 6, 7, 8];

/** ESCs and the motor output range. A copter's motors are MOT_*; a QuadPlane's
 *  lift motors are the same AP_Motors parameters under Q_M_* (planeSetup.ts). */
export function EscPage() {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const prefix = useApp((s) => motorPrefix(s.params));
  const quad = prefix === "Q_M_";
  const pwmType = useApp((s) => s.params[`${prefix}PWM_TYPE`]?.value);
  const escCal = useApp((s) => s.params.ESC_CALIBRATION?.value);
  const issues = useApp((s) => escIssues(prefix, s.params).join(","));
  const cls = useApp((s) => s.profile?.kind.class);
  const sysid = useApp((s) => s.t?.sysid);
  const docs = useParamDocs((s) => s.params);
  useEffect(() => {
    if (sysid) void loadArduPilotDocs(`${sysid}:ardupilot`);
  }, [sysid]);
  // Rover's MOT_PWM_TYPE numbers differ from Copter's (4 is BrushedBiPolar, DShot is 5-8):
  // take the names from the vehicle's own docs; ours are Copter's (and QuadPlane's Q_M_).
  const ownTypes = valueList(docFor(docs, `${prefix}PWM_TYPE`));
  const ugv = cls === "rover" || cls === "boat";
  const pwmTypes = ownTypes.length ? ownTypes : ugv ? null : PWM_TYPES.map((v) => ({ v, label: t(`setup.esc.type.${v}`) }));
  const [safe, setSafe] = useState(confirmed.props);
  const [busy, setBusy] = useState(false);
  const dshot = isDigitalPwmType(pwmType, cls);
  // ESC_CALIBRATION is ArduCopter's; ArduRover and plain ArduPlane have none.
  const calKind = useApp((s) => escCalKind(s.params, dshot));
  const pending = escCal === 3;

  const armCal = async () => {
    if (!(await beginOnVehicle("esc", false))) return;
    setBusy(true);
    await run(core.escCalArm(), "setup.esc.armedForBoot");
    setBusy(false);
  };

  return (
    <div>
      {/* A plain fixed-wing has no MOT_* settings, so nothing under this title. */}
      {pwmType !== undefined && <SectionTitle>{t(quad ? "setup.esc.vtolProtocol" : "setup.esc.protocol")}</SectionTitle>}
      {quad && <Lead>{t("setup.esc.vtolLead")}</Lead>}
      {issues &&
        issues.split(",").map((i) => (
          <p key={i} data-testid={`esc-issue-${i}`} className="mx-3 mb-2 px-2.5 py-2 rounded border border-warn/40 bg-warn/10 text-[11.5px] text-fg leading-relaxed max-w-[560px]">
            {t(`setup.esc.issue.${i}`, { p: prefix })}
          </p>
        ))}
      {pwmTypes ? (
        <ParamSelect name={`${prefix}PWM_TYPE`} label={t("setup.esc.pwmType")} help={t("setup.rebootNeeded")} options={pwmTypes} />
      ) : (
        <ParamNumber name={`${prefix}PWM_TYPE`} label={t("setup.esc.pwmType")} help={t("setup.rebootNeeded")} step={1} min={0} />
      )}
      {dshot ? (
        // AP_MotorsMulticopter::update_throttle_range sets 1000-2000 itself when every motor output is digital.
        <Lead>{t("setup.esc.dshotRange")}</Lead>
      ) : (
        <>
          <ParamNumber name={`${prefix}PWM_MIN`} label={t("setup.esc.pwmMin")} help={t("setup.esc.pwmRangeHelp")} unit="µs" min={1} max={2000} />
          <ParamNumber name={`${prefix}PWM_MAX`} label={t("setup.esc.pwmMax")} help={t("setup.esc.pwmRangeHelp")} unit="µs" min={1} max={2200} />
        </>
      )}
      <ParamNumber name={`${prefix}SPIN_ARM`} label={t("setup.esc.spinArm")} help={t("setup.esc.spinArmHelp")} step={0.01} min={0} max={0.2} />
      <ParamNumber name={`${prefix}SPIN_MIN`} label={t("setup.esc.spinMin")} help={t("setup.esc.spinMinHelp")} step={0.01} min={0} max={0.3} />
      <ParamNumber name={`${prefix}SPIN_MAX`} label={t("setup.esc.spinMax")} step={0.01} min={0.8} max={1} />

      <SectionTitle>{t("setup.esc.title")}</SectionTitle>
      {calKind === "dshot" ? (
        <Lead>{t("setup.esc.dshot")}</Lead>
      ) : calKind === "quadplane" ? (
        <QuadPlaneEscCal />
      ) : calKind === "manual" ? (
        <>
          <PropsOff onChange={setSafe} />
          <Lead>
            <span data-testid="esc-cal-manual">{t("setup.esc.manual")}</span>
          </Lead>
        </>
      ) : (
        <>
          <Lead>{t("setup.esc.lead")}</Lead>
          <PropsOff onChange={setSafe} />
          <div className="mx-3 mt-2 rounded-lg border border-line p-3">
            <ol>
              <Step n={1} state={pending ? "done" : "now"}>
                {t("setup.esc.step1")}
              </Step>
              <Step n={2} state={pending ? "now" : "todo"}>
                {t("setup.esc.step2")}
              </Step>
              <Step n={3} state={pending ? "now" : "todo"}>
                {t("setup.esc.step3")}
              </Step>
              <Step n={4} state="todo">
                {t("setup.esc.step4")}
              </Step>
            </ol>
            <div className="mt-2 max-w-[320px]">
              {pending ? (
                <div className="flex items-center gap-2">
                  <span className="text-[11.5px] text-warn">{t("setup.esc.pending")}</span>
                  <button className="btn btn-ghost ms-auto" onClick={() => run(core.setParam("ESC_CALIBRATION", 0), "setup.esc.cancelled")}>
                    {t("common.cancel")}
                  </button>
                </div>
              ) : (
                <SlideToConfirm
                  label={t("setup.esc.slide")}
                  releaseLabel={t("setup.esc.release")}
                  tone="danger"
                  disabled={!safe || armed || escCal === undefined}
                  busy={busy}
                  onConfirm={armCal}
                />
              )}
            </div>
            {armed && <p className="text-[11px] text-warn mt-2">{t("setup.disarmFirst")}</p>}
          </div>
        </>
      )}
    </div>
  );
}

/** QuadPlane ESC calibration: ArduPlane has no "calibrate on next boot"; Q_ESC_CAL
 *  passes the throttle stick (1) or full throttle (2) to the lift motors while
 *  armed in QSTABILIZE, and resets to 0 at every boot (wiki: quadplane-esc-calibration).
 *  Set while armed in QSTABILIZE, 2 spins every lift motor at full throttle at
 *  once (QuadPlane::run_esc_calibration), so a mode is only chosen disarmed,
 *  with the props-off box ticked and a second tap; Off is always there. */
function QuadPlaneEscCal() {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const cal = useApp((s) => s.params.Q_ESC_CAL?.value);
  const [safe, setSafe] = useState(confirmed.props);
  const choose = async (v: number) => {
    if (!(await beginOnVehicle("esc", false))) return;
    await run(core.setParam("Q_ESC_CAL", v), "params.saved", { name: "Q_ESC_CAL", value: v });
  };
  return (
    <>
      <Lead>{t("setup.esc.qLead")}</Lead>
      <PropsOff onChange={setSafe} />
      {cal !== undefined && (
        <div className="mx-3 mt-2 flex flex-wrap items-center gap-2 text-[12px]" data-testid="q-esc-cal">
          <span className="text-muted">{t("setup.esc.qParam")}:</span>
          <b>{t(`setup.esc.qCal.${cal}`, { defaultValue: String(cal) })}</b>
          {[1, 2].map((v) => (
            <ConfirmButton key={v} className="btn h-6" disabled={armed || !safe || cal === v} confirmText={t("setup.esc.qConfirm")} onConfirm={() => void choose(v)}>
              {t(`setup.esc.qCal.${v}`)}
            </ConfirmButton>
          ))}
          <button className="btn h-6" disabled={cal === 0} onClick={() => void run(core.setParam("Q_ESC_CAL", 0), "setup.esc.cancelled")}>
            {t("setup.esc.qCal.0")}
          </button>
        </div>
      )}
      {cal !== undefined && <p className="mx-3 mt-1 text-[10.5px] text-dim">{t("setup.esc.qParamHelp")}</p>}
      {armed && <p className="mx-3 mt-1 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
      <div className="mx-3 mt-2 rounded-lg border border-line p-3 max-w-[560px]">
        <ol className="list-decimal ps-5 text-[11.5px] leading-relaxed text-fg">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <li key={n}>{t(`setup.esc.qStep${n}`)}</li>
          ))}
        </ol>
      </div>
    </>
  );
}
