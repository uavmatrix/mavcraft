// Motor test and ESC calibration. Both spin motors, so both sit behind a
// "propellers removed" check and only work while disarmed.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../lib/core";
import { run } from "../../lib/actions";
import { frameLayout, motorCount, motorLetter } from "../../lib/calibration";
import { useApp, useVehicle } from "../../lib/store";
import { ParamNumber, ParamSelect, SectionTitle } from "../../components/ParamControls";
import { SlideToConfirm } from "../../components/SlideToConfirm";
import { FrameDiagram, FrameLegend } from "./FrameDiagram";
import { Lead, Step, useLiveFrame } from "./common";
import { beginOnVehicle, burstOnVehicle, stopThenRelease } from "../../lib/setupVehicle";
import { usePendingFrameReboot } from "../../components/FrameRebootNotice";

/** Shared for the session: confirming once covers both pages. */
let propsOffConfirmed = false;

export function PropsOff({ onChange }: { onChange: (v: boolean) => void }) {
  const { t } = useTranslation();
  const [on, setOn] = useState(propsOffConfirmed);
  return (
    <label className={`mx-3 flex items-center gap-2 rounded-md border px-3 py-2 text-[12px] ${on ? "border-line" : "border-warn/60 bg-warn/10"}`}>
      <input
        type="checkbox"
        checked={on}
        onChange={(e) => {
          propsOffConfirmed = e.target.checked;
          setOn(e.target.checked);
          onChange(e.target.checked);
        }}
      />
      <span>
        <b>{t("setup.motors.propsOff")}</b> <span className="text-muted">{t("setup.motors.propsOffHelp")}</span>
      </span>
    </label>
  );
}

export function MotorTestPage() {
  const { t } = useTranslation();
  // A QuadPlane's lift motors use Q_FRAME_CLASS / Q_FRAME_TYPE.
  const fc = useApp((s) => (s.params.FRAME_CLASS ?? s.params.Q_FRAME_CLASS)?.value ?? 1);
  const ft = useApp((s) => (s.params.FRAME_TYPE ?? s.params.Q_FRAME_TYPE)?.value ?? 1);
  const armed = useVehicle((v) => v.armed, false);
  // Motor numbers are the multicopter layout's: on a rover motor 1 is the
  // throttle, and plain ArduPlane has no motor test. The core refuses others.
  const kind = useApp((s) => s.profile?.kind);
  const multirotor = kind?.firmware === "ardupilot" && (kind.class === "copter" || (kind.class === "plane" && kind.vtol === "yes"));
  const [safe, setSafe] = useState(propsOffConfirmed);
  const [throttle, setThrottle] = useState(7);
  const [secs, setSecs] = useState(2);
  const [active, setActive] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The multicopter layouts mean nothing on a rover, boat or sub (FRAME_CLASS 1 is a Rover there).
  const layout = multirotor ? frameLayout(fc, ft) : null;
  const count = layout?.length ?? motorCount(fc);
  const tests = Array.from({ length: count }, (_, i) => i + 1);
  // A new QuadPlane frame isn't built until a reboot: the test would spin the old frame's motors.
  const frameWaits = usePendingFrameReboot().length > 0;
  const canSpin = safe && !armed && multirotor && !frameWaits;

  // Live output per motor, by test letter.
  const outOf = (test: number) => layout?.find((m) => m.test === test)?.out ?? test;
  const bars = useRef<Record<number, HTMLDivElement | null>>({});
  const circles = useRef<Record<number, SVGCircleElement | null>>({});
  useLiveFrame((tel) => {
    for (const test of tests) {
      const v = tel.servo?.[outOf(test) - 1] ?? 0;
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
  useEffect(() => () => clearTimeout(timer.current), []);

  // Asked once (naming the drone, two or more connected), then held while you test.
  // Leaving the page stops the motors first, while the drone is still held, so
  // the stop can't go to another drone; only then is it let go.
  const motors = useRef(count);
  motors.current = count;
  useEffect(() => () => stopThenRelease("motorTest", () => core.motorTestStop(motors.current)), []);
  const spin = async (test: number, n = 1) => {
    if (!canSpin) return;
    if (!(await burstOnVehicle("motorTest", Math.max(30000, secs * n * 1000 + 5000)))) return;
    setActive(test);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setActive(null), secs * n * 1000);
    void run(core.motorTest(test, throttle, secs, n));
  };
  const stop = () => {
    clearTimeout(timer.current);
    setActive(null);
    void run(core.motorTestStop(count));
  };

  return (
    <div>
      <SectionTitle>{t("setup.motors.title")}</SectionTitle>
      <Lead>{t("setup.motors.lead")}</Lead>
      <PropsOff onChange={setSafe} />
      {armed && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
      {kind && !multirotor && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.motors.notMultirotor")}</p>}
      {frameWaits && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.motors.frameReboot")}</p>}
      <div className="mx-3 mt-2 rounded-lg border border-line bg-panel p-3 flex gap-4">
        <div className="shrink-0 flex flex-col items-center gap-1">
          {layout ? (
            <FrameDiagram
              layout={layout}
              size={190}
              active={active}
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
          <div className="flex items-center gap-2 text-[11px] text-dim">
            {t("setup.motors.duration")}
            <div className="seg">
              {[1, 2, 3, 5].map((s) => (
                <button key={s} data-on={secs === s} onClick={() => setSecs(s)}>
                  {s} s
                </button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-4 gap-1">
            {tests.map((n) => (
              <button
                key={n}
                className={`btn h-8 font-semibold ${active === n ? "btn-primary" : ""}`}
                disabled={!canSpin}
                onClick={() => spin(n)}
                title={t("setup.motors.output", { n: outOf(n) })}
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
          <div key={n} className="grid grid-cols-[60px_1fr] items-center gap-2 h-[18px]">
            <span className="text-[11px] text-dim num">
              {motorLetter(n)} · {t("setup.motors.out", { n: outOf(n) })}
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
    </div>
  );
}

const PWM_TYPES = [0, 1, 2, 3, 4, 5, 6, 7, 8];

export function EscPage() {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const pwmType = useApp((s) => s.params.MOT_PWM_TYPE?.value);
  const escCal = useApp((s) => s.params.ESC_CALIBRATION?.value);
  const [safe, setSafe] = useState(propsOffConfirmed);
  const [busy, setBusy] = useState(false);
  const dshot = pwmType !== undefined && pwmType >= 4 && pwmType <= 7;
  const pending = escCal === 3;

  const armCal = async () => {
    if (!(await beginOnVehicle("esc", false))) return;
    setBusy(true);
    await run(core.escCalArm(), "setup.esc.armedForBoot");
    setBusy(false);
  };

  return (
    <div>
      <SectionTitle>{t("setup.esc.protocol")}</SectionTitle>
      <ParamSelect
        name="MOT_PWM_TYPE"
        label={t("setup.esc.pwmType")}
        help={t("setup.rebootNeeded")}
        options={PWM_TYPES.map((v) => ({ v, label: t(`setup.esc.type.${v}`) }))}
      />
      <ParamNumber name="MOT_PWM_MIN" label={t("setup.esc.pwmMin")} help={t("setup.esc.zeroRc3")} unit="µs" min={0} max={2000} />
      <ParamNumber name="MOT_PWM_MAX" label={t("setup.esc.pwmMax")} help={t("setup.esc.zeroRc3")} unit="µs" min={0} max={2200} />
      <ParamNumber name="MOT_SPIN_ARM" label={t("setup.esc.spinArm")} help={t("setup.esc.spinArmHelp")} step={0.01} min={0} max={0.2} />
      <ParamNumber name="MOT_SPIN_MIN" label={t("setup.esc.spinMin")} help={t("setup.esc.spinMinHelp")} step={0.01} min={0} max={0.3} />
      <ParamNumber name="MOT_SPIN_MAX" label={t("setup.esc.spinMax")} step={0.01} min={0.8} max={1} />

      <SectionTitle>{t("setup.esc.title")}</SectionTitle>
      {dshot ? (
        <Lead>{t("setup.esc.dshot")}</Lead>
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
