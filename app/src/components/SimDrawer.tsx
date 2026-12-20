// Simulator drawer: start ArduPilot or PX4 SITL at a home picked on the Fly
// map (drag the orange pin, or right-click › Simulate here), as one vehicle or
// a swarm, and see the running ones with Restart and Stop. See lib/sitl.ts.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Download, MapPin, Play, RotateCcw, Square, TerminalSquare, X } from "lucide-react";
import { airframeIconSvg, type AirframeGlyph } from "./airframeIcon";
import { Fold } from "./Fold";
import { HelpTip } from "./HelpTip";
import { SimFaults, SimFaultsButton } from "./SimFaults";
import {
  SIM_AUTOPILOTS,
  SIM_CLASSES,
  SIM_SPEEDS,
  autopilotOf,
  autoSimHome,
  autoSimHomeFrom,
  classAvailable,
  framesOf,
  pickAutopilot,
  progressText,
  refreshSims,
  restartSim,
  setSimOwn,
  simCore,
  simHome,
  simName,
  simOwn,
  startSim,
  startSimBridge,
  stopSim,
  useSim,
  useSimPrefs,
  type SimClass,
  type SimInstance,
  type SimOwn,
} from "../lib/sitl";
import { useFleet, vehicleColor } from "../lib/fleet";
import { useApp } from "../lib/store";

const GLYPH: Record<SimClass, AirframeGlyph> = {
  multirotor: "quadX",
  plane: "plane",
  vtol: "vtol",
  heli: "heli",
  rover: "rover",
  sub: "rov",
};

export function SimDrawer() {
  const { t } = useTranslation();
  const p = useSimPrefs();
  const info = useSim((s) => s.info);
  const running = useSim((s) => s.running);
  const starting = useSim((s) => s.starting);
  const progress = useSim((s) => s.progress);
  const error = useSim((s) => s.error);
  const planToFly = useSim((s) => s.planToFly);
  useEffect(() => {
    void startSimBridge();
    void refreshSims();
    const id = setInterval(() => void refreshSims(), 3000);
    return () => clearInterval(id);
  }, []);
  const frame = info?.frames.find((f) => f.model === p.model);
  const cls: SimClass = frame?.class ?? "multirotor";
  const ap = autopilotOf(info, p.model);
  const px4 = ap === "px4";
  // On Windows PX4 runs the download in WSL: no build of your own.
  const ownBuildOk = !(px4 && info?.host === "windows");
  const own = simOwn(p, ap);
  const setOwn = (patch: Partial<SimOwn>) => setSimOwn(ap, patch);
  const useBinary = own.useBinary && ownBuildOk;
  // Re-render when the automatic home moves (the drone's home arrives); a string so telemetry ticks don't.
  const homeKey = useApp(() => JSON.stringify(simHome()));
  const home = useMemo(() => JSON.parse(homeKey) as ReturnType<typeof simHome>, [homeKey]);
  // With no drone connected now or before, forgetting the picked spot goes back to the default spot, not a drone's home.
  const autoFrom = useApp(() => autoSimHomeFrom());
  const prebuilt = !!info && info.programs.length > 0;
  const canStart = !!info && classAvailable(info, cls, useBinary, ap) && (!useBinary || own.binary.trim() !== "");
  const pickClass = (c: SimClass) => {
    const first = framesOf(info, c, ap)[0];
    if (first) p.set({ model: first.model });
  };
  const count = Math.max(1, Math.min(info?.maxInstances ?? 32, Math.round(p.count) || 1));

  return (
    <div className="p-3 flex flex-col gap-3 text-[12px]" data-testid="sim-drawer">
      <p className="text-muted text-[11.5px] leading-snug">{t("sim.intro")}</p>

      <div className="rounded-md border border-line bg-raised/40 px-2.5 py-2 flex gap-2 items-start">
        <MapPin size={15} className="text-primary mt-[1px] shrink-0" />
        <div className="min-w-0">
          <b>{t("sim.home")}</b>{" "}
          <span className="num text-muted">{`${home.lat.toFixed(6)}, ${home.lon.toFixed(6)}`}</span>
          <div className="text-[11px] mt-0.5 flex items-center gap-1.5 flex-wrap" data-testid="sim-home-from">
            <span className="text-muted">{t(`sim.homeFrom.${home.from}`)}</span>
            {(home.from === "picked" || home.from === "plan") && (
              <button className="text-primary hover:underline" onClick={autoSimHome} title={t(autoFrom === "town" ? "sim.homeAutoTownHint" : "sim.homeAutoHint")}>
                {t(autoFrom === "town" ? "sim.homeAutoTown" : "sim.homeAuto")}
              </button>
            )}
          </div>
          <div className="text-dim text-[11px]">{t("sim.homeHint")}</div>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <h5 className="text-[10.5px] font-semibold text-dim uppercase tracking-wider flex-1">{t("sim.autopilot")}</h5>
        <div className="seg" data-testid="sim-autopilot">
          {SIM_AUTOPILOTS.map((a) => (
            <button key={a} data-on={a === ap} data-autopilot={a} onClick={() => pickAutopilot(info, a)}>
              {a === "px4" ? "PX4" : "ArduPilot"}
            </button>
          ))}
        </div>
      </div>

      <div>
        <h5 className="text-[10.5px] font-semibold text-dim uppercase tracking-wider mb-1.5">{t("sim.vehicle")}</h5>
        <div className="grid grid-cols-3 gap-1.5">
          {SIM_CLASSES.map((c) => {
            const on = c === cls;
            const ok = classAvailable(info, c, useBinary, ap);
            return (
              <button
                key={c}
                disabled={!ok}
                data-class={c}
                title={ok ? undefined : t(px4 && framesOf(info, c, ap).length === 0 ? "sim.px4.noClass" : "sim.notHere")}
                data-on={on || undefined}
                onClick={() => pickClass(c)}
                className={`flex flex-col items-center gap-1 rounded-md border px-1 py-2 text-[11.5px] disabled:opacity-40 ${on ? "border-primary bg-primary-soft text-fg" : "border-line hover:bg-raised text-muted"}`}
              >
                <span dangerouslySetInnerHTML={{ __html: airframeIconSvg(GLYPH[c], 26, on ? "var(--primary)" : "currentColor") }} />
                {t(`sim.class.${c}`)}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-x-2.5 gap-y-2">
        <label className="flex flex-col gap-1">
          <span className="text-muted text-[11px]">{t("sim.model")}</span>
          <select className="input" value={p.model} onChange={(e) => p.set({ model: e.target.value })}>
            {framesOf(info, cls, ap).map((f) => (
              <option key={f.model} value={f.model}>
                {modelName(t, f.model)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-muted text-[11px]">{t("sim.firmware")}</span>
          {px4 ? (
            // One PX4 release: the one this app's archives are built from.
            <select className="input" value="px4" disabled data-testid="sim-px4-version">
              <option value="px4">{useBinary ? t("sim.ownBuild") : `PX4 ${info?.px4Version ?? ""}`}</option>
            </select>
          ) : (
            <select className="input" value={p.channel} disabled={useBinary} onChange={(e) => p.set({ channel: e.target.value as typeof p.channel })}>
              {(["stable", "beta", "dev"] as const).map((c) => (
                <option key={c} value={c}>
                  {t(`sim.channel.${c}`)}
                </option>
              ))}
            </select>
          )}
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-muted text-[11px]">{t("sim.heading")}</span>
          <input
            className="input num"
            type="number"
            min={0}
            max={359}
            disabled={px4}
            title={px4 ? t("sim.px4.heading") : undefined}
            value={px4 ? 0 : p.heading}
            onChange={(e) => p.set({ heading: (((Math.round(Number(e.target.value)) || 0) % 360) + 360) % 360 })}
          />
        </label>
        <div className="flex flex-col gap-1">
          <span className="text-muted text-[11px]">{t("sim.speed")}</span>
          <div className="seg self-start">
            {SIM_SPEEDS.map((s) => (
              <button key={s} data-on={p.speedup === s} onClick={() => p.set({ speedup: s })}>
                {s}×
              </button>
            ))}
          </div>
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-muted text-[11px]">
            {t("sim.count")} <HelpTip text={t("sim.countHint")} />
          </span>
          <input
            className="input num"
            type="number"
            min={1}
            max={info?.maxInstances ?? 32}
            value={p.count}
            onChange={(e) => p.set({ count: Math.max(1, Math.min(info?.maxInstances ?? 32, Math.round(Number(e.target.value)) || 1)) })}
          />
        </label>
        <label className="flex items-center gap-1.5 self-end h-7" title={t("sim.wipeHint")}>
          <input type="checkbox" checked={p.wipe} onChange={(e) => p.set({ wipe: e.target.checked })} />
          {t("sim.wipe")}
        </label>
      </div>

      {!prebuilt && info && <p className="text-warn text-[11.5px]">{t("sim.noPrebuilt")}</p>}
      {prebuilt && !useBinary && (
        <p className="text-dim text-[11px] flex gap-1 items-start" data-testid="sim-download-note">
          <Download size={12} className="mt-[1px] shrink-0" />
          {px4 ? t("sim.px4.downloadNote", { version: info?.px4Version ?? "" }) : t("sim.downloadNote")}
        </p>
      )}
      {px4 && info?.host === "windows" && <p className="text-dim text-[11px]">{t("sim.px4.wslNote")}</p>}

      {planToFly && (
        <div className="rounded-md border border-primary/50 bg-primary-soft px-2.5 py-1.5 flex items-center gap-2 text-[11.5px]" data-testid="sim-plan">
          <span className="flex-1">{t("sim.planNote", { count: planToFly.length - 1 })}</span>
          <button className="btn btn-ghost h-5 w-5 p-0" title={t("common.cancel")} onClick={() => useSim.getState().set({ planToFly: null })}>
            <X size={12} />
          </button>
        </div>
      )}

      <button className="btn btn-primary h-8 gap-1.5" disabled={!canStart || starting} onClick={() => void startSim()} data-testid="sim-start">
        <Play size={12} fill="currentColor" />
        {starting ? (progress ? progressText(progress) : t("sim.starting")) : t("sim.start", { count })}
      </button>
      {error && !starting && <p className="text-bad text-[11.5px] whitespace-pre-wrap break-words">{error}</p>}

      {running.length > 0 && (
        <div>
          <div className="flex items-center mb-1.5">
            <h5 className="flex-1 text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("sim.running", { count: running.length })}</h5>
            {running.length > 1 && (
              <button className="btn h-6 px-2 text-xs text-bad" onClick={() => void stopSim()}>
                {t("sim.stopAll")}
              </button>
            )}
          </div>
          <div className="rounded-md border border-line divide-y divide-line">
            {running.map((r) => (
              <RunningRow key={r.instance} r={r} />
            ))}
          </div>
        </div>
      )}

      <SimFaults />

      <Fold id="advanced" title={t("sim.advanced")} summary={useBinary ? t("sim.ownBuild") : own.extra || undefined}>
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-muted text-[11px]">
              {t(px4 ? "sim.px4.extra" : "sim.extra")} {px4 && <HelpTip text={t("sim.px4.extraHint")} />}
            </span>
            <input className="input num" placeholder={px4 ? "MPC_XY_VEL_MAX=8" : "--rate 400"} value={own.extra} onChange={(e) => setOwn({ extra: e.target.value })} />
          </label>
          {ownBuildOk && (
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={own.useBinary} onChange={(e) => setOwn({ useBinary: e.target.checked })} />
              {t("sim.useBinary")}
            </label>
          )}
          {useBinary && (
            <div className="flex gap-1.5">
              <input className="input flex-1 min-w-0 num" placeholder={px4 ? "…/build/px4_sitl_default/bin/px4" : t("sim.binaryPlaceholder")} value={own.binary} onChange={(e) => setOwn({ binary: e.target.value })} />
              <button
                className="btn h-7 px-2"
                onClick={async () => {
                  const f = await simCore.pickBinary().catch(() => null);
                  if (f) setOwn({ binary: f });
                }}
              >
                {t("sim.browse")}
              </button>
            </div>
          )}
          {ownBuildOk && <p className="text-dim text-[11px]">{t(px4 ? "sim.px4.binaryHint" : "sim.binaryHint")}</p>}
        </div>
      </Fold>
    </div>
  );
}

function RunningRow({ r }: { r: SimInstance }) {
  const { t } = useTranslation();
  const [out, setOut] = useState<string[] | null>(null);
  // Re-render when the fleet or a vehicle name changes, so the name follows.
  useFleet((s) => s.vehicles);
  useApp((s) => s.settings.vehicleMeta);
  const name = simName(r);
  const label = `${name} · ${modelName(t, r.model)}`;
  const what = !r.alive
    ? t("sim.exited")
    : r.autopilot === "px4"
      ? r.version
        ? `PX4 ${r.version}`
        : `PX4 · ${t("sim.ownBuild")}`
      : r.version
        ? `${t(`sim.channel.${r.channel ?? "stable"}`)} ${r.version}`
        : r.channel
          ? t(`sim.channel.${r.channel}`)
          : t("sim.ownBuild");
  return (
    <div className="px-2.5 py-1.5">
      <div className="flex items-center gap-1.5">
        <i className="w-2 h-2 rounded-full shrink-0" style={{ background: r.alive ? vehicleColor(r.sysid) : "var(--bad)" }} />
        <div className="flex-1 min-w-0">
          <b className="block truncate" title={label}>
            {label}
          </b>
          <span className="block truncate text-dim text-[11px] num">
            {what} · TCP {r.url.split(":").pop()}
          </span>
        </div>
        <SimFaultsButton r={r} />
        <button className="btn btn-ghost h-6 w-6 p-0 shrink-0" title={t("sim.output")} aria-label={t("sim.output")} onClick={async () => setOut(out ? null : await simCore.output(r.instance).catch(() => []))}>
          <TerminalSquare size={13} />
        </button>
        <button className="btn h-6 w-6 p-0 shrink-0" title={t("sim.restart")} aria-label={t("sim.restart")} onClick={() => void restartSim(r.instance)}>
          <RotateCcw size={12} />
        </button>
        <button className="btn h-6 px-1.5 text-xs gap-1 text-bad shrink-0" onClick={() => void stopSim(r.instance)}>
          <Square size={9} fill="currentColor" />
          {t("sim.stop")}
        </button>
      </div>
      {out && <pre className="mt-1.5 max-h-40 overflow-auto text-[10.5px] leading-tight bg-bg rounded p-1.5 text-muted whitespace-pre-wrap">{out.slice(-40).join("\n") || "—"}</pre>}
    </div>
  );
}

/** "Quad X", "QuadPlane tilt rotor"... the SITL model name when there is no nicer one. */
export function modelName(t: TFunction, model: string): string {
  return t(`sim.models.${model}`, { defaultValue: model });
}
