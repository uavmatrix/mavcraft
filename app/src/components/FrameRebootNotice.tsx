// "Reboot to use the new frame": shown in Setup and Params once a QuadPlane's
// Q_FRAME_CLASS, Q_FRAME_TYPE or Q_TILT_TYPE (or another boot-only plane
// parameter, such as Q_ENABLE or SCHED_LOOP_RATE) differs from what it booted with
// (lib/frameReboot.ts), with a Reboot button that is off while armed.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { useApp, useVehicle } from "../lib/store";
import { useFleet } from "../lib/fleet";
import { rebootAndReload } from "../lib/rebootReload";
import { onlyFrameParams, pendingFrameParams, useFrameBoot } from "../lib/frameReboot";
import { ConfirmButton } from "./VehicleActions";

/** The active vehicle's frame parameters that wait for a reboot (empty when none). */
export function usePendingFrameReboot(): string[] {
  const sysid = useApp((s) => s.paramsOf);
  const booted = useFrameBoot((s) => (sysid === null ? undefined : s.booted[sysid]));
  const params = useApp((s) => s.params);
  return pendingFrameParams(booted, params);
}

export function FrameRebootNotice({ className = "mx-3 mb-2" }: { className?: string }) {
  const { t } = useTranslation();
  const pending = usePendingFrameReboot();
  const armed = useVehicle((v) => v.armed, false);
  const sysid = useApp((s) => s.paramsOf);
  const [rebooting, setRebooting] = useState(false);
  if (pending.length === 0) return null;

  const reboot = async () => {
    setRebooting(true);
    const back = await rebootAndReload({
      reboot: async () => {
        if ((await run(core.reboot(), "actions.rebooting")) === undefined) throw new Error("reboot refused");
      },
      health: () => useFleet.getState().vehicles.find((v) => v.sysid === sysid)?.health,
      refresh: () => core.refreshParams(),
    }).catch(() => false);
    setRebooting(false);
    if (!back) useApp.getState().toast("warn", t("frameReboot.notBack"));
  };

  return (
    <div data-testid="frame-reboot" className={`${className} flex items-center gap-3 rounded-md border border-warn/50 bg-warn/10 px-3 py-2 text-[11.5px] leading-relaxed max-w-[640px]`}>
      <RotateCcw size={14} className="text-warn shrink-0" />
      <span className="flex-1 min-w-0">
        {onlyFrameParams(pending) ? (
          <>
            <b className="text-fg">{t("frameReboot.title")}</b> <span className="text-muted">{t("frameReboot.body", { params: pending.join(", ") })}</span>
          </>
        ) : (
          <>
            <b className="text-fg">{t("frameReboot.titleAny")}</b> <span className="text-muted">{t("frameReboot.bodyAny", { params: pending.join(", ") })}</span>
          </>
        )}
        {armed && <span className="block text-warn">{t("frameReboot.disarmFirst")}</span>}
      </span>
      <ConfirmButton className="btn btn-primary h-7 shrink-0" disabled={armed || rebooting} confirmText={t("frameReboot.confirm")} onConfirm={() => void reboot()}>
        {rebooting ? t("frameReboot.rebooting") : t("frameReboot.reboot")}
      </ConfirmButton>
    </div>
  );
}
