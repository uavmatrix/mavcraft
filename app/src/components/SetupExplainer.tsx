// What a Setup page is for, shown when it can't be used on this vehicle (or no
// vehicle is connected): a picture, what the page does, what it needs, why it
// isn't available here, and the one safe step that switches it on, if any.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity,
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  AudioWaveform,
  Battery,
  Cable,
  Camera,
  Compass,
  Cpu,
  Fan,
  Fingerprint,
  Gamepad2,
  Gauge,
  House,
  LineChart,
  Lock,
  Magnet,
  MonitorPlay,
  Move3d,
  Network,
  Plane,
  PlaneTakeoff,
  Radar,
  Radio,
  RotateCw,
  Satellite,
  SatelliteDish,
  ScanEye,
  ShieldAlert,
  SlidersHorizontal,
  Timer,
  Wand2,
  Waves,
  Wifi,
  Wind,
  Umbrella,
  Zap,
} from "lucide-react";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { useApp, useVehicle } from "../lib/store";
import type { PageState } from "../lib/setupAvailability";
import type { SetupPage } from "../lib/setupPages";
import { ConfirmButton } from "./VehicleActions";

type Icon = typeof Cpu;

export const SETUP_ICONS: Record<SetupPage, Icon> = {
  frame: Move3d,
  vtol: PlaneTakeoff,
  loopRate: Timer,
  firstHover: ArrowUpFromLine,
  quicktune: Wand2,
  rtl: House,
  surfaces: Plane,
  planeAutotune: Wand2,
  modes: SlidersHorizontal,
  accel: Activity,
  compass: Compass,
  compassmot: Magnet,
  radio: Radio,
  joystick: Gamepad2,
  motors: Fan,
  esc: Zap,
  failsafe: ShieldAlert,
  arming: Lock,
  heliSwash: RotateCw,
  heliRotor: Fan,
  heliTail: RotateCw,
  rtk: Satellite,
  tracker: SatelliteDish,
  serial: Cable,
  battery: Battery,
  servos: SlidersHorizontal,
  airspeed: Wind,
  rangefinder: ArrowDownToLine,
  flow: ScanEye,
  gimbal: Camera,
  parachute: Umbrella,
  sub: Waves,
  transponder: Radar,
  remoteid: Fingerprint,
  osd: MonitorPlay,
  can: Network,
  wifi: Wifi,
  tuningInitial: Wand2,
  tuning: Gauge,
  tuningExt: Gauge,
  tuningGraph: LineChart,
  tuningNotch: AudioWaveform,
};

/** The page's picture: its icon on a soft orange tile with a faint grid. */
export function PageArt({ page, size = 112 }: { page: SetupPage; size?: number }) {
  const Ico = SETUP_ICONS[page] ?? Cpu;
  return (
    <div
      aria-hidden
      className="relative shrink-0 rounded-2xl border border-primary/25 overflow-hidden grid place-items-center"
      style={{
        width: size,
        height: size,
        background:
          "radial-gradient(circle at 30% 25%, color-mix(in oklab, var(--color-primary) 28%, transparent), transparent 70%), var(--color-panel)",
      }}
    >
      <div
        className="absolute inset-0 opacity-[0.18]"
        style={{
          backgroundImage: "radial-gradient(var(--color-primary) 1px, transparent 1px)",
          backgroundSize: `${Math.round(size / 9)}px ${Math.round(size / 9)}px`,
        }}
      />
      <div className="absolute -inset-px rounded-2xl ring-1 ring-inset ring-white/5" />
      <Ico size={Math.round(size * 0.42)} strokeWidth={1.4} className="relative text-primary drop-shadow-[0_2px_8px_rgba(0,0,0,0.35)]" />
    </div>
  );
}

/** The page's title as Setup lists it. */
function usePageTitle(page: SetupPage) {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  return t(fw === "px4" ? `setup.px4.pages.${page}` : `setup.pages.${page}`, { defaultValue: t(`setup.pages.${page}`) });
}

/** Full explainer, in place of a page that can't be used here. */
export function SetupExplainer({ page, state }: { page: SetupPage; state: Exclude<PageState, { kind: "ok" } | { kind: "off" }> }) {
  const { t } = useTranslation();
  const title = usePageTitle(page);
  const needs = t(`pageInfo.pages.${page}.needs`, { returnObjects: true, defaultValue: [] }) as unknown;
  const list = Array.isArray(needs) ? (needs as string[]) : [];
  const why = state.kind === "noVehicle" ? "noVehicle" : state.why;
  const goto = state.kind === "unavailable" ? state.goto : undefined;
  return (
    <div data-testid="setup-explainer" data-page={page} className="px-3 pt-3 pb-6 max-w-[640px]">
      <div className="flex gap-5 items-center">
        <PageArt page={page} />
        <div className="min-w-0">
          <h4 className="text-[17px] font-semibold text-fg leading-tight">{title}</h4>
          <p className="mt-1.5 text-[12.5px] text-muted leading-relaxed">{t(`pageInfo.pages.${page}.what`, { defaultValue: "" })}</p>
        </div>
      </div>

      <div className={`mt-5 rounded-lg border px-3 py-2.5 flex gap-2.5 ${state.kind === "noVehicle" ? "border-line bg-panel" : "border-warn/40 bg-warn/10"}`}>
        <AlertTriangle size={15} className={`shrink-0 mt-px ${state.kind === "noVehicle" ? "text-dim" : "text-warn"}`} />
        <div className="min-w-0">
          <div className="text-[11.5px] font-semibold text-fg">{state.kind === "noVehicle" ? t("pageInfo.connect") : t(`pageInfo.hint.${state.why}`)}</div>
          <p className="text-[11.5px] text-muted leading-relaxed">{t(`pageInfo.why.${why}`)}</p>
        </div>
      </div>

      {list.length > 0 && (
        <>
          <h5 className="mt-5 mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-dim">{t("pageInfo.needsTitle")}</h5>
          <ul className="space-y-1">
            {list.map((n) => (
              <li key={n} className="flex items-start gap-2 text-[12px] text-fg">
                <span className="mt-[7px] w-1.5 h-1.5 rounded-full bg-primary shrink-0" />
                {n}
              </li>
            ))}
          </ul>
        </>
      )}

      <div className="mt-5 flex flex-wrap gap-2">
        {state.kind === "noVehicle" && (
          <button className="btn btn-primary" onClick={() => useApp.getState().showDrawer("link")}>
            {t("pageInfo.connect")}
          </button>
        )}
        {state.kind === "unavailable" && state.enable && <EnableButton step={state.enable} />}
        {goto && (
          <button className="btn" onClick={() => useApp.getState().set({ setupPage: goto })}>
            {t("pageInfo.open", { page: t(`setup.px4.pages.${goto}`, { defaultValue: t(`setup.pages.${goto}`) }) })}
          </button>
        )}
      </div>
    </div>
  );
}

/** Write the one parameter that switches the feature on, then offer the reboot it needs. */
function EnableButton({ step }: { step: { param: string; value: number; reboot: boolean } }) {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const [sent, setSent] = useState(false);
  if (sent && step.reboot) {
    return (
      <div className="flex items-center gap-2">
        <span className="text-[11.5px] text-warn">{t("pageInfo.enabled", { param: step.param })}</span>
        <ConfirmButton className="btn" disabled={armed} confirmText={t("pageInfo.rebootConfirm")} onConfirm={() => run(core.reboot(), "actions.rebooting")}>
          {t("pageInfo.reboot")}
        </ConfirmButton>
      </div>
    );
  }
  return (
    <button
      className="btn btn-primary"
      disabled={armed || sent}
      title={`${step.param} = ${step.value}`}
      onClick={async () => {
        if ((await run(core.setParam(step.param, step.value))) !== undefined) setSent(true);
      }}
    >
      {t("pageInfo.enable")}
    </button>
  );
}

/** A slim header over a page whose device is switched off: what it is, and that it's off. */
export function SetupOffBanner({ page }: { page: SetupPage }) {
  const { t } = useTranslation();
  return (
    <div data-testid="setup-off" className="mx-3 mt-2 mb-3 flex gap-3 items-center rounded-lg border border-line bg-panel p-2.5">
      <PageArt page={page} size={48} />
      <div className="min-w-0">
        <p className="text-[12px] text-fg leading-snug">{t(`pageInfo.pages.${page}.what`, { defaultValue: "" })}</p>
        <p className="text-[11px] text-dim mt-0.5">{t("pageInfo.offLead")}</p>
      </div>
    </div>
  );
}
