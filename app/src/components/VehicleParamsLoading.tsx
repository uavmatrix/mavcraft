// Shown in place of a Setup, Parameters or Tools page while the drone the
// selector bar names hasn't sent its parameters yet (lib/vehicleLoading.ts).
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, RotateCw } from "lucide-react";
import { core } from "../lib/core";
import { activeVehicleColor, useFleet, useShownSysid, vehicleName } from "../lib/fleet";
import { run } from "../lib/actions";
import { useApp } from "../lib/store";
import { paramsWait, STALL_MS, useParamsWait, type ParamsWait } from "../lib/vehicleLoading";
import { VehicleGlyph } from "./SetupVehicleBar";

/** What the pages should show for the drone the bar names now. */
export function useParamsWaitState(): ParamsWait {
  const vehicles = useFleet((f) => f.vehicles.length);
  const switching = useFleet((f) => f.switching);
  const shown = useShownSysid();
  const paramsOf = useApp((s) => s.paramsOf);
  const progress = useApp((s) => s.paramProgress);
  const dismissed = useParamsWait((s) => s.dismissed);
  const [stalled, setStalled] = useState(false);
  const target = vehicles >= 2 ? (switching ?? shown) : shown;
  const waiting = paramsWait({ vehicles, switching, shown, paramsOf, progress, dismissed: null, stalled: false }).kind !== "ready";
  // Stalled: nothing new (no switch, no progress) for a while.
  useEffect(() => {
    setStalled(false);
    if (!waiting) return;
    const id = setTimeout(() => setStalled(true), STALL_MS);
    return () => clearTimeout(id);
  }, [waiting, target, progress?.received]);
  // "Show anyway" was for one drone.
  useEffect(() => {
    if (dismissed !== null && dismissed !== target) useParamsWait.getState().set({ dismissed: null });
  }, [dismissed, target]);
  return paramsWait({ vehicles, switching, shown, paramsOf, progress, dismissed, stalled });
}

/**
 * `children` once the named drone's parameters are here; until then, what is
 * loading. Pages start afresh for each drone, so nothing typed or read for
 * the previous one is left on screen.
 */
export function VehicleParamsGate({ children, off = false }: { children: ReactNode; off?: boolean }) {
  const w = useParamsWaitState();
  const shown = useShownSysid();
  // `off`: a page that doesn't act on the drone (a Tools page for ground equipment).
  if (off || w.kind === "ready") return <Fragment key={off ? "any" : (shown ?? 0)}>{children}</Fragment>;
  return <VehicleParamsLoading wait={w} />;
}

function VehicleParamsLoading({ wait }: { wait: Exclude<ParamsWait, { kind: "ready" }> }) {
  const { t } = useTranslation();
  const v = useFleet((f) => f.vehicles.find((x) => x.sysid === wait.sysid));
  const [retrying, setRetrying] = useState(false);
  const name = vehicleName(wait.sysid);
  const color = activeVehicleColor(wait.sysid);
  const known = wait.total > 0;
  const pct = known ? Math.min(100, Math.round((wait.received / wait.total) * 100)) : 0;
  const stalled = wait.kind === "stalled";
  const retry = async () => {
    setRetrying(true);
    await run(core.refreshParams());
    setRetrying(false);
  };
  return (
    <div className="flex-1 min-w-0 grid place-items-center p-6" role="status" aria-live="polite" data-params-loading={wait.sysid} data-stalled={stalled || undefined}>
      <div className="w-[min(420px,100%)] panel bg-panel px-5 py-4" style={{ borderTop: `2px solid ${color}` }}>
        <div className="flex items-center gap-3">
          {v ? <VehicleGlyph v={v} color={color} size={30} /> : null}
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold truncate">{t(stalled ? "setupVehicle.loading.stalled" : "setupVehicle.loading.title", { name })}</div>
            <div className="text-[11.5px] text-dim">{t(stalled ? "setupVehicle.loading.stalledHelp" : "setupVehicle.loading.help", { name })}</div>
          </div>
          {!stalled && <Loader2 size={16} className="animate-spin text-primary shrink-0" aria-hidden />}
        </div>
        <div className="mt-3 h-1.5 rounded-full bg-raised overflow-hidden" aria-hidden>
          {known ? (
            <div className="h-full rounded-full transition-[width] duration-300" style={{ width: `${pct}%`, background: color }} />
          ) : stalled ? null : (
            <div className="h-full w-1/3 rounded-full animate-pulse" style={{ background: color }} />
          )}
        </div>
        <div className="mt-1.5 flex items-center text-[11px] text-dim num">
          <span className={known ? "text-[12.5px] font-semibold text-fg" : undefined} data-params-count>{known ? t("setupVehicle.loading.count", { received: wait.received, total: wait.total }) : t("setupVehicle.loading.asking")}</span>
          <span className="flex-1" />
          {known && <span>{pct}%</span>}
        </div>
        {stalled && (
          <div className="mt-3 flex items-center gap-2 justify-end">
            <button className="btn btn-ghost h-7" onClick={() => useParamsWait.getState().set({ dismissed: wait.sysid })} data-params-show-anyway>
              {t("setupVehicle.loading.showAnyway")}
            </button>
            <button className="btn h-7" disabled={retrying} onClick={() => void retry()} data-params-retry>
              <RotateCw size={12} className={retrying ? "animate-spin" : ""} aria-hidden />
              {t("setupVehicle.loading.retry")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Inline, on a page that just switched a feature on: its settings are on their way. */
export function ParamsFetching({ what }: { what: string }) {
  const { t } = useTranslation();
  const shown = useShownSysid();
  const progress = useApp((s) => s.paramProgress);
  return (
    <div className="mx-3 my-2 flex items-center gap-2 rounded-md border border-line bg-panel px-3 py-2 text-[12px]" role="status" aria-live="polite" data-params-fetching>
      <Loader2 size={14} className="animate-spin text-primary shrink-0" aria-hidden />
      <span className="flex-1">{t("setupVehicle.fetching", { what, name: shown !== null ? vehicleName(shown) : t("setupVehicle.theVehicle") })}</span>
      {progress && progress.total > 0 && <span className="num text-dim text-[11px]">{t("setupVehicle.loading.count", { received: progress.received, total: progress.total })}</span>}
    </div>
  );
}
