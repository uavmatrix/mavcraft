// PX4 lists only the parameters of modules that are running, and starts a
// module at boot. Turning a driver on (MNT_MODE_IN for the gimbal) therefore
// shows none of its settings until the vehicle restarts: this says so and
// offers the restart, then reads the parameters again. ArduPilot does the same
// with the pins and scales of a battery monitor, so a page can give its own `body`.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { useApp, useVehicle } from "../../../lib/store";
import { useFleet } from "../../../lib/fleet";
import { rebootAndReload } from "../../../lib/rebootReload";
import { ConfirmButton } from "../../../components/VehicleActions";

export function RebootToSee({ body = "setup.px4.rebootToSee.body" }: { body?: string }) {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const sysid = useApp((s) => s.paramsOf);
  const [rebooting, setRebooting] = useState(false);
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
    <div
      data-testid="px4-reboot-to-see"
      className="mx-3 my-2 flex items-center gap-3 rounded-md border border-warn/50 bg-warn/10 px-3 py-2 text-[11.5px] leading-relaxed max-w-[640px]"
    >
      <RotateCcw size={14} className="text-warn shrink-0" />
      <span className="flex-1 min-w-0">
        <b className="text-fg">{t("setup.px4.rebootToSee.title")}</b>{" "}
        <span className="text-muted">{t(body)}</span>
        {armed && <span className="block text-warn">{t("frameReboot.disarmFirst")}</span>}
      </span>
      <ConfirmButton className="btn btn-primary h-7 shrink-0" disabled={armed || rebooting} confirmText={t("frameReboot.confirm")} onConfirm={() => void reboot()}>
        {rebooting ? t("frameReboot.rebooting") : t("frameReboot.reboot")}
      </ConfirmButton>
    </div>
  );
}
