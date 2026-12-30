// Setup › Motors for iNav and Betaflight boards: a hold-to-spin motor test.
// A motor spins only while its button is held. The page renews the test
// every 250 ms; letting go, leaving the page or losing focus stops it, and
// the bridge stops the motors itself if the renewals stop coming.
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { errorText } from "../../../lib/actions";
import { useVehicle } from "../../../lib/store";
import { SectionTitle } from "../../../components/ParamControls";
import { burstOnVehicle, stopThenRelease, useHold } from "../../../lib/setupVehicle";
import { Lead } from "../common";
import { PropsOff } from "../MotorsPage";
import { usePropsOff } from "../../../lib/propsOff";

const RENEW_MS = 250;
const POLL_MS = 300;
/** The most a test may ask for, in percent of the way from stop to full. */
const MAX_PCT = 30;

export function MspMotorsPage() {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const [stop, setStop] = useState<number[] | null>(null);
  const [outputs, setOutputs] = useState<number[]>([]);
  const safe = usePropsOff();
  const [pct, setPct] = useState(8);
  const [spinning, setSpinning] = useState<number | "all" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const renew = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  // Bumped by every release, focus loss and unmount: a start still waiting
  // (on the vehicle hold) when it changes must not spin anything.
  const gen = useRef(0);
  const inflight = useRef(false);
  const stopRef = useRef<number[] | null>(null);
  stopRef.current = stop;

  // Stop values: the outputs while disarmed and nothing is being tested.
  // Read again after every disarm; never kept from an armed board, whose
  // outputs are the running motors.
  const loads = useRef(0);
  const load = useCallback(async () => {
    const mine = ++loads.current;
    setErr(null);
    try {
      const m = await core.mspMotors();
      // Armed or disarmed while the answer was on its way: these may be running motors.
      if (mine !== loads.current) return;
      setStop(m.outputs);
      setOutputs(m.outputs);
    } catch (e) {
      if (mine === loads.current) setErr(errorText(e));
    }
  }, []);

  // Live outputs while the page is open.
  useEffect(() => {
    const id = setInterval(() => {
      void core
        .mspMotors()
        .then((m) => setOutputs(m.outputs))
        .catch(() => {});
    }, POLL_MS);
    return () => clearInterval(id);
  }, []);

  const end = useCallback(() => {
    gen.current++;
    const was = renew.current;
    clearInterval(renew.current);
    renew.current = undefined;
    setSpinning(null);
    const s = stopRef.current;
    if (was && s) void core.mspMotorStop(s).catch((e) => setErr(errorText(e)));
  }, []);

  useEffect(() => {
    loads.current++;
    setErr(null); // and with it Read again, until the first read below has failed
    if (armed) {
      end();
      setStop(null);
      return;
    }
    // Give the board a moment to drop its armed outputs.
    const id = setTimeout(() => void load(), 1000);
    return () => clearTimeout(id);
  }, [armed, end, load]);

  // Leaving the page stops the motors while the drone is still held.
  useEffect(
    () => () => {
      gen.current++;
      clearInterval(renew.current);
      renew.current = undefined;
      const s = stopRef.current;
      if (s) stopThenRelease("motorTest", () => core.mspMotorStop(s));
    },
    [],
  );
  // The window losing focus can swallow the release: stop then too.
  useEffect(() => {
    window.addEventListener("blur", end);
    document.addEventListener("visibilitychange", end);
    return () => {
      window.removeEventListener("blur", end);
      document.removeEventListener("visibilitychange", end);
    };
  }, [end]);

  const canSpin = safe && !armed && !!stop && stop.length > 0;
  const begin = async (which: number | "all") => {
    if (!canSpin || !stop || renew.current) return;
    const mine = ++gen.current;
    if (!(await burstOnVehicle("motorTest", 5000)) || gen.current !== mine || renew.current) return;
    const percent = stop.map((_, i) => (which === "all" || which === i ? pct : 0));
    const send = () => {
      // The drone stays held while the button is: renew the hold, and stop
      // if it has gone (it can't switch to another drone mid-test).
      if (!useHold.getState().held?.kinds.includes("motorTest")) return end();
      void burstOnVehicle("motorTest", 5000);
      // One renewal at a time: a slow link must not queue them up.
      if (inflight.current) return;
      inflight.current = true;
      void core
        .mspMotorTest(stop, percent)
        .catch((e) => {
          if (gen.current === mine) {
            setErr(errorText(e));
            end();
          }
        })
        .finally(() => (inflight.current = false));
    };
    setErr(null);
    setSpinning(which);
    renew.current = setInterval(send, RENEW_MS);
    send();
  };
  const hold = (which: number | "all") => ({
    onPointerDown: (e: React.PointerEvent) => {
      (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
      void begin(which);
    },
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
    onKeyDown: (e: React.KeyboardEvent) => (e.key === " " || e.key === "Enter") && !e.repeat && void begin(which),
    onKeyUp: (e: React.KeyboardEvent) => (e.key === " " || e.key === "Enter") && end(),
    onBlur: end,
  });

  return (
    <div>
      <SectionTitle>{t("setup.msp.motors.title")}</SectionTitle>
      <Lead>{t("setup.msp.motors.lead")}</Lead>
      <PropsOff />
      {armed && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
      {err && <p className="px-3 pt-2 text-[11px] text-bad">{err}</p>}
      {/* Without the stop values nothing here can spin: ask for them again, as the other pages do. */}
      {err && !stop && !armed && (
        <button className="btn h-7 px-3 mx-3 mt-2" onClick={() => void load()}>
          {t("setup.msp.retry")}
        </button>
      )}
      {stop && stop.length === 0 && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.msp.motors.none")}</p>}
      {!stop && !err && <Lead>{t("setup.msp.motors.loading")}</Lead>}
      {stop && stop.length > 0 && (
        <div className="mx-3 mt-2 rounded-lg border border-line bg-panel p-3 flex flex-col gap-3">
          <label className="text-[11px] text-dim">
            {t("setup.msp.motors.throttle")} <b className="text-fg num">{pct}%</b>
            <input type="range" min={1} max={MAX_PCT} value={pct} disabled={spinning != null} onChange={(e) => setPct(Number(e.target.value))} className="w-full accent-(--primary)" />
          </label>
          <div className="grid gap-x-3 gap-y-1.5 items-center text-xs" style={{ gridTemplateColumns: "auto 1fr 52px" }}>
            {stop.map((s, i) => {
              const v = outputs[i] ?? 0;
              const w = Math.max(0, Math.min(100, ((v - s) / Math.max(1, 2000 - s)) * 100));
              return (
                <div key={i} className="contents">
                  <button className={`btn h-8 px-3 select-none touch-none ${spinning === i ? "btn-primary" : ""}`} disabled={!canSpin || (spinning != null && spinning !== i)} {...hold(i)}>
                    {t("setup.msp.motors.hold", { n: i + 1 })}
                  </button>
                  <div className="relative h-2.5 rounded-sm bg-raised overflow-hidden">
                    <div className="absolute inset-y-0 left-0 bg-primary" style={{ width: `${w}%` }} />
                  </div>
                  <span className="num text-end">{v}</span>
                </div>
              );
            })}
          </div>
          <button className={`btn h-8 px-3 self-start select-none touch-none ${spinning === "all" ? "btn-primary" : ""}`} disabled={!canSpin || (spinning != null && spinning !== "all")} {...hold("all")}>
            {t("setup.msp.motors.holdAll")}
          </button>
          <p className="text-[10.5px] text-dim">{t("setup.msp.motors.note")}</p>
        </div>
      )}
    </div>
  );
}
