// ArduRover's and a boat's motor test: throttle, steering, left and right
// throttle (AP_MotorsUGV), each from -100 to 100 %. The vehicle arms itself
// for the test and disarms when it ends; a new test takes the running one's place.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core, isCoreError } from "../../lib/core";
import { errorText, run } from "../../lib/actions";
import { useApp, useVehicle } from "../../lib/store";
import { SectionTitle } from "../../components/ParamControls";
import { Lead, useLiveFrame } from "./common";
import { burstOnVehicle, shownSysid, stopThenRelease } from "../../lib/setupVehicle";
import { UgvTestTracker, ugvMotorOutputs } from "../../lib/ugvMotorTest";
import { PropsOff, propsOffSoFar } from "./MotorsPage";

export function UgvMotorTest({ boat }: { boat: boolean }) {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const params = useApp((s) => s.params);
  const outputs = useMemo(() => ugvMotorOutputs(params), [params]);
  const [safe, setSafe] = useState(() => propsOffSoFar(boat ? "props" : "wheels"));
  const [pct, setPct] = useState(20);
  const [secs, setSecs] = useState(2);
  const [active, setActive] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Stop only a test started here that may still run: stopping ends with the
  // vehicle disarming, so a rover armed otherwise is left alone.
  const tests = useRef(new UgvTestTracker());
  const canSpin = safe && !armed && outputs.length > 0;

  // Live PWM of each output's servos.
  const pwm = useRef<Record<number, HTMLSpanElement | null>>({});
  useLiveFrame((tel) => {
    for (const o of outputs) {
      const el = pwm.current[o.test];
      if (el) el.textContent = o.servos.map((n) => tel.servo?.[n - 1] ?? "–").join(" / ");
    }
  });
  useEffect(() => () => clearTimeout(timer.current), []);
  // Leaving the page ends a running test while the vehicle is still held.
  useEffect(() => () => stopThenRelease("motorTest", () => endTest(tests.current)), []);

  const spin = async (test: number) => {
    if (!canSpin) return;
    if (!(await burstOnVehicle("motorTest", secs * 1000 + 3000))) return;
    const sysid = shownSysid();
    const started = tests.current.start(sysid, secs, Date.now());
    setActive(test);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setActive(null), secs * 1000);
    try {
      await core.ugvMotorTest(test, pct, secs, sysid ?? undefined);
    } catch (e) {
      // Refused: it never ran. Without an answer it may be running, so Stop still ends it.
      if (!(isCoreError(e) && e.code === "timeout")) {
        tests.current.failed(started.id);
        clearTimeout(timer.current);
        setActive(null);
      }
      useApp.getState().toast("error", errorText(e), { source: isCoreError(e) && e.code === "rejected" ? "command" : "app" });
    }
  };
  const stop = () => {
    clearTimeout(timer.current);
    setActive(null);
    void run(endTest(tests.current));
  };

  return (
    <div>
      <SectionTitle>{t("setup.motors.title")}</SectionTitle>
      <Lead>{t("setup.motors.ugvLead")}</Lead>
      <PropsOff onChange={setSafe} wheels={!boat} />
      {armed && active === null && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
      {outputs.length === 0 && Object.keys(params).length > 0 && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.motors.ugvNone")}</p>}
      <div className="mx-3 mt-2 rounded-lg border border-line bg-panel p-3 flex flex-col gap-2 max-w-[560px]">
        <label className="text-[11px] text-dim">
          <span className="flex items-center gap-2">
            {t("setup.motors.throttle")}
            <input
              type="number"
              min={-100}
              max={100}
              step={1}
              value={pct}
              onChange={(e) => {
                const v = Math.round(Number(e.target.value));
                if (Number.isFinite(v)) setPct(Math.max(-100, Math.min(100, v)));
              }}
              className="input h-6 w-16 num text-fg"
              data-testid="ugv-pct"
            />
            %
          </span>
          <input type="range" min={-100} max={100} value={pct} onChange={(e) => setPct(Number(e.target.value))} className="w-full accent-(--primary)" />
          <span className="text-[10.5px]">{t("setup.motors.ugvHint")}</span>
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
        <div className="flex flex-col gap-1">
          {outputs.map((o) => (
            <div key={o.test} className="grid grid-cols-[160px_1fr_auto] items-center gap-2">
              <button
                className={`btn h-8 font-semibold ${active === o.test ? "btn-primary" : ""}`}
                disabled={!canSpin}
                onClick={() => spin(o.test)}
                data-testid={`ugv-test-${o.test}`}
              >
                {t(`setup.motors.ugv.${o.name}`, { n: o.test })}
              </button>
              <span className="text-[11px] text-dim num">{o.servos.map((n) => t("setup.motors.output", { n })).join(", ")}</span>
              <span
                className="text-[11px] text-muted num"
                ref={(el) => {
                  pwm.current[o.test] = el;
                }}
              />
            </div>
          ))}
        </div>
        <button className="btn btn-danger" onClick={stop}>
          {t("setup.motors.stop")}
        </button>
      </div>
      <p className="px-3 pt-2 text-[10.5px] text-dim max-w-[560px]">{t("setup.motors.ugvRc")}</p>
    </div>
  );
}

/** Stop the test this page started, on the vehicle it runs on, if it may still run. */
async function endTest(tests: UgvTestTracker): Promise<void> {
  const r = tests.running(Date.now());
  if (!r) return;
  await core.ugvMotorTestStop(r.sysid ?? undefined);
  tests.stopped(r.id);
}
