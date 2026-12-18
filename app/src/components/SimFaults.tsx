// Simulator drawer: inject failures (GPS, baro, compass, motor, battery, RC)
// and set wind, gusts and turbulence on a running ArduPilot simulator, now or
// on a timer. Only simulators started here are offered; see lib/simFaults.ts.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Wind as WindIcon, X, Zap } from "lucide-react";
import { HelpTip } from "./HelpTip";
import { useFleet } from "../lib/fleet";
import { useSim, type SimInstance } from "../lib/sitl";
import {
  FAULTS,
  WIND_PRESETS,
  canInject,
  clearAllFaults,
  clearFault,
  faultLabel,
  injectFault,
  setWind,
  useSimFaultPrefs,
  useSimFaults,
  type ActiveFault,
  type BatteryLevel,
  type FaultId,
  type Wind,
} from "../lib/simFaults";

/** Which running simulator the section works on (the row's ⚡ button picks it). */
export const useSimFaultTarget = (() => {
  let listeners: (() => void)[] = [];
  let current: number | null = null;
  return {
    get: () => current,
    pick(instance: number) {
      current = instance;
      listeners.forEach((l) => l());
      document.querySelector("[data-testid=sim-faults]")?.scrollIntoView({ block: "start", behavior: "smooth" });
    },
    subscribe(l: () => void) {
      listeners.push(l);
      return () => {
        listeners = listeners.filter((x) => x !== l);
      };
    },
  };
})();

export function SimFaults() {
  const { t } = useTranslation();
  const running = useSim((s) => s.running);
  // Re-check which simulators answer as ArduPilot when the fleet changes.
  useFleet((s) => s.vehicles);
  const usable = running.filter(canInject);
  const [picked, setPicked] = useState<number | null>(useSimFaultTarget.get());
  useEffect(() => useSimFaultTarget.subscribe(() => setPicked(useSimFaultTarget.get())), []);
  // Only ArduPilot simulators take failures and wind (PX4 ones are left out).
  if (running.every((x) => x.autopilot === "px4")) return null;
  const r = usable.find((x) => x.instance === picked) ?? usable[0];

  return (
    <div className="flex flex-col gap-2.5 border-t border-line pt-2.5" data-testid="sim-faults">
      <div className="flex items-center gap-1.5">
        <h5 className="flex-1 text-[10.5px] font-semibold text-dim uppercase tracking-wider">
          {t("simFaults.title")} <HelpTip text={t("simFaults.help")} />
        </h5>
        {usable.length > 1 && r && (
          <select className="input h-6 text-[11px] py-0" value={r.instance} onChange={(e) => setPicked(Number(e.target.value))} data-testid="sim-faults-vehicle" aria-label={t("simFaults.vehicle")}>
            {usable.map((x) => (
              <option key={x.instance} value={x.instance}>
                {t("sim.vehicleName", { n: x.sysid })}
              </option>
            ))}
          </select>
        )}
      </div>
      {!r ? (
        <p className="text-dim text-[11px]">{t("simFaults.waiting")}</p>
      ) : (
        <>
          <Failures r={r} />
          <WindControls key={r.instance} r={r} />
        </>
      )}
    </div>
  );
}

function num(v: string, lo: number, hi: number, round = false) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  const c = Math.min(hi, Math.max(lo, n));
  return round ? Math.round(c) : c;
}

function Failures({ r }: { r: SimInstance }) {
  const { t } = useTranslation();
  const p = useSimFaultPrefs();
  const active = useSimFaults((s) => s.faults[r.instance]) ?? [];
  const busy = useSimFaults((s) => (s.busy[r.instance] ?? 0) > 0);
  const opts = { glitchM: p.glitchM, driftMs: p.driftMs, motor: p.motor, thrustPct: p.thrustPct, battery: p.battery };
  const f = p.fault;
  // Already on: Clear it first (re-injecting would lose what Clear has to undo).
  const isOn = active.some((a) => a.id === f && a.state === "on");
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5 text-[11px] text-muted">
        <Zap size={12} className="text-warn" />
        {t("simFaults.failures")}
      </div>
      <div className="grid grid-cols-2 gap-x-2.5 gap-y-2">
        <label className="flex flex-col gap-1 col-span-2">
          <span className="text-muted text-[11px]">{t("simFaults.failure")}</span>
          <select className="input" value={f} onChange={(e) => p.set({ fault: e.target.value as FaultId })} data-testid="sim-fault-pick">
            {FAULTS.map((id) => (
              <option key={id} value={id}>
                {t(`simFaults.kind.${id}`)}
              </option>
            ))}
          </select>
          <span className="text-dim text-[11px] leading-snug">{t(`simFaults.what.${f}`)}</span>
        </label>
        {f === "gpsGlitch" && (
          <label className="flex flex-col gap-1">
            <span className="text-muted text-[11px]">{t("simFaults.glitchM")}</span>
            <input className="input num" type="number" min={1} max={5000} value={p.glitchM} onChange={(e) => p.set({ glitchM: num(e.target.value, 1, 5000) })} />
          </label>
        )}
        {f === "baroDrift" && (
          <label className="flex flex-col gap-1">
            <span className="text-muted text-[11px]">{t("simFaults.driftMs")}</span>
            <input className="input num" type="number" step={0.1} min={-5} max={5} value={p.driftMs} onChange={(e) => p.set({ driftMs: num(e.target.value, -5, 5) })} />
          </label>
        )}
        {f === "motorFail" && (
          <>
            <label className="flex flex-col gap-1">
              <span className="text-muted text-[11px]">{t("simFaults.motor")}</span>
              <input className="input num" type="number" min={1} max={8} value={p.motor} onChange={(e) => p.set({ motor: num(e.target.value, 1, 8, true) })} data-testid="sim-fault-motor" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-muted text-[11px]">{t("simFaults.thrust")}</span>
              <input className="input num" type="number" min={0} max={100} step={10} value={p.thrustPct} onChange={(e) => p.set({ thrustPct: num(e.target.value, 0, 100, true) })} />
            </label>
          </>
        )}
        {f === "battery" && (
          <label className="flex flex-col gap-1 col-span-2">
            <span className="text-muted text-[11px]">{t("simFaults.batteryTo")}</span>
            <div className="seg self-start">
              {(["low", "critical", "empty"] as BatteryLevel[]).map((b) => (
                <button key={b} data-on={p.battery === b} onClick={() => p.set({ battery: b })}>
                  {t(`simFaults.label.battery.${b}`)}
                </button>
              ))}
            </div>
          </label>
        )}
        <label className="flex flex-col gap-1">
          <span className="text-muted text-[11px]">{t("simFaults.delay")}</span>
          <input className="input num" type="number" min={0} max={3600} value={p.delay} onChange={(e) => p.set({ delay: num(e.target.value, 0, 3600, true) })} data-testid="sim-fault-delay" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-muted text-[11px]">
            {t("simFaults.lasts")} <HelpTip text={t("simFaults.lastsHint")} />
          </span>
          <input className="input num" type="number" min={0} max={3600} value={p.lasts} onChange={(e) => p.set({ lasts: num(e.target.value, 0, 3600, true) })} data-testid="sim-fault-lasts" />
        </label>
      </div>
      <button className="btn h-7 gap-1.5 text-warn border-warn/50" disabled={busy || isOn} onClick={() => void injectFault(r, f, opts, p.delay, p.lasts)} data-testid="sim-fault-inject">
        <Zap size={12} />
        {p.delay > 0 ? t("simFaults.injectIn", { s: p.delay }) : t("simFaults.inject")}
      </button>
      {active.length > 0 && (
        <div className="rounded-md border border-warn/40 divide-y divide-line" data-testid="sim-faults-active">
          {active.map((a) => (
            <ActiveRow key={a.id} r={r} a={a} />
          ))}
          {active.length > 1 && (
            <div className="px-2 py-1 flex justify-end">
              <button className="btn h-6 px-2 text-xs" onClick={() => void clearAllFaults(r)}>
                {t("simFaults.clearAll")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function useSecondTick(on: boolean) {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => setN((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [on]);
}

function ActiveRow({ r, a }: { r: SimInstance; a: ActiveFault }) {
  const { t } = useTranslation();
  useSecondTick(a.at !== null);
  const left = a.at !== null ? Math.max(0, Math.ceil((a.at - Date.now()) / 1000)) : null;
  const when = a.state === "pending" ? t("simFaults.startsIn", { s: left }) : left !== null ? t("simFaults.endsIn", { s: left }) : t("simFaults.onUntilCleared");
  return (
    <div className="px-2 py-1.5 flex items-center gap-1.5 text-[11.5px]" data-fault={a.id} data-state={a.state}>
      <i className={`w-2 h-2 rounded-full shrink-0 ${a.state === "on" ? "bg-warn" : "border border-warn"}`} />
      <span className="flex-1 min-w-0 truncate">
        <b>{faultLabel(a.id, a.opts)}</b> <span className="text-dim num">· {when}</span>
      </span>
      <button className="btn h-6 px-1.5 text-xs gap-1 shrink-0" onClick={() => void clearFault(r, a.id)} title={a.state === "pending" ? t("simFaults.cancel") : t("simFaults.clear")}>
        <X size={11} />
        {a.state === "pending" ? t("simFaults.cancel") : t("simFaults.clear")}
      </button>
    </div>
  );
}

function WindControls({ r }: { r: SimInstance }) {
  const { t } = useTranslation();
  const p = useSimFaultPrefs();
  const applied = useSimFaults((s) => s.wind[r.instance]);
  const busy = useSimFaults((s) => (s.busy[r.instance] ?? 0) > 0);
  const [w, setW] = useState<Wind>(applied ?? p.wind);
  const edit = (patch: Partial<Wind>) => setW((o) => ({ ...o, ...patch }));
  const same = applied && JSON.stringify(applied) === JSON.stringify(w);
  const apply = (x: Wind) => {
    setW(x);
    p.set({ wind: x });
    void setWind(r, x);
  };
  const field = (k: keyof Wind, label: string, lo: number, hi: number, step = 1) => (
    <label className="flex flex-col gap-1">
      <span className="text-muted text-[11px]">{label}</span>
      <input className="input num" type="number" min={lo} max={hi} step={step} value={w[k]} onChange={(e) => edit({ [k]: num(e.target.value, lo, hi) })} data-testid={`sim-wind-${k}`} />
    </label>
  );
  return (
    <div className="flex flex-col gap-2" data-testid="sim-wind">
      <div className="flex items-center gap-1.5 text-[11px] text-muted">
        <WindIcon size={12} className="text-primary" />
        <span className="flex-1">{t("simFaults.wind")}</span>
        {applied && <span className="text-dim num">{t("simFaults.windNow", { speed: applied.speed, dir: applied.dir })}</span>}
      </div>
      <div className="seg self-start">
        {(Object.keys(WIND_PRESETS) as (keyof typeof WIND_PRESETS)[]).map((k) => (
          <button key={k} onClick={() => apply({ ...WIND_PRESETS[k], dir: k === "calm" ? WIND_PRESETS.calm.dir : w.dir })} data-testid={`sim-wind-preset-${k}`}>
            {t(`simFaults.preset.${k}`)}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-3 gap-x-2 gap-y-2">
        {field("speed", t("simFaults.speed"), 0, 60, 0.5)}
        {field("dir", t("simFaults.dir"), 0, 359)}
        {field("gust", t("simFaults.gust"), 0, 30, 0.5)}
        {field("turb", t("simFaults.turb"), 0, 20, 0.5)}
        {field("vert", t("simFaults.vert"), -90, 90)}
      </div>
      <button className="btn h-7" disabled={busy || !!same} onClick={() => apply(w)} data-testid="sim-wind-apply">
        {t("simFaults.applyWind")}
      </button>
    </div>
  );
}

/** The ⚡ button on a running simulator's row: work on it in the section below. */
export function SimFaultsButton({ r }: { r: SimInstance }) {
  const { t } = useTranslation();
  const n = useSimFaults((s) => (s.faults[r.instance] ?? []).length);
  useFleet((s) => s.vehicles);
  if (!canInject(r)) return null;
  return (
    <button
      className={`btn btn-ghost h-6 px-1 gap-0.5 shrink-0 text-xs ${n ? "text-warn" : ""}`}
      title={t("simFaults.button")}
      aria-label={t("simFaults.button")}
      onClick={() => useSimFaultTarget.pick(r.instance)}
      data-testid="sim-faults-button"
    >
      <Zap size={12} />
      {n > 0 && <span className="num">{n}</span>}
    </button>
  );
}
