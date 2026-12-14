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
import { burstOnVehicle, stopThenRelease } from "../../../lib/setupVehicle";
import { Lead } from "../common";
import { PropsOff, propsOffSoFar } from "../MotorsPage";

const RENEW_MS = 250;
const POLL_MS = 300;
/** The most a test may ask for, in percent of the way from stop to full. */
const MAX_PCT = 30;

export function MspMotorsPage() {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const [stop, setStop] = useState<number[] | null>(null);
  const [outputs, setOutputs] = useState<number[]>([]);
  const [safe, setSafe] = useState(propsOffSoFar);
  const [pct, setPct] = useState(8);
  const [spinning, setSpinning] = useState<number | "all" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const renew = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  // The button is down now: a start that resolves after the release must not spin.
  const held = useRef(false);
  const stopRef = useRef<number[] | null>(null);
  stopRef.current = stop;

  // Stop values: the outputs while nothing is being tested.
  const load = useCallback(async () => {
    try {
      const m = await core.mspMotors();
      setStop(m.outputs);
      setOutputs(m.outputs);
      setErr(null);
    } catch (e) {
      setErr(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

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
    held.current = false;
    clearInterval(renew.current);
    renew.current = undefined;
    setSpinning(null);
    const s = stopRef.current;
    if (s) void core.mspMotorStop(s).catch((e) => setErr(errorText(e)));
  }, []);

  // Leaving the page stops the motors while the drone is still held.
  useEffect(
    () => () => {
      clearInterval(renew.current);
      const s = stopRef.current;
      if (s) stopThenRelease("motorTest", () => core.mspMotorStop(s));
    },
    [],
  );
  // The window losing focus can swallow the release: stop then too.
  useEffect(() => {
    const off = () => renew.current && end();
    window.addEventListener("blur", off);
    document.addEventListener("visibilitychange", off);
    return () => {
      window.removeEventListener("blur", off);
      document.removeEventListener("visibilitychange", off);
    };
  }, [end]);
  useEffect(() => {
    if (armed && renew.current) end();
  }, [armed, end]);

  const canSpin = safe && !armed && !!stop && stop.length > 0;
  const begin = async (which: number | "all") => {
    if (!canSpin || !stop || renew.current) return;
    held.current = true;
    if (!(await burstOnVehicle("motorTest", 60000)) || !held.current || renew.current) return;
    const percent = stop.map((_, i) => (which === "all" || which === i ? pct : 0));
    const send = () => void core.mspMotorTest(stop, percent).catch((e) => (setErr(errorText(e)), end()));
    setErr(null);
    setSpinning(which);
    send();
    renew.current = setInterval(send, RENEW_MS);
  };
  const hold = (which: number | "all") => ({
    onPointerDown: (e: React.PointerEvent) => {
      (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
      void begin(which);
    },
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: () => renew.current && end(),
    onKeyDown: (e: React.KeyboardEvent) => (e.key === " " || e.key === "Enter") && !e.repeat && void begin(which),
    onKeyUp: (e: React.KeyboardEvent) => (e.key === " " || e.key === "Enter") && end(),
    onBlur: () => renew.current && end(),
  });

  return (
    <div>
      <SectionTitle>{t("setup.msp.motors.title")}</SectionTitle>
      <Lead>{t("setup.msp.motors.lead")}</Lead>
      <PropsOff onChange={setSafe} />
      {armed && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
      {err && <p className="px-3 pt-2 text-[11px] text-bad">{err}</p>}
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
