// "Restart the board to use this", with a button that does it. Shown until the
// board has restarted, also after leaving the page (lib/mspRestart.ts).
import { useTranslation } from "react-i18next";
import { ConfirmButton } from "../../../components/VehicleActions";
import { run } from "../../../lib/actions";
import { core } from "../../../lib/core";
import { useMspRestart, type RestartFor } from "../../../lib/mspRestart";
import { useApp, useVehicle } from "../../../lib/store";

/** Whether settings of `page` wait for the board on show to restart. */
export function useRestartWaits(page: RestartFor): boolean {
  const sysid = useApp((s) => s.t?.sysid);
  return useMspRestart((s) => sysid !== undefined && !!s.waiting[sysid]?.includes(page));
}

export function RestartNote({ page, text }: { page: RestartFor; text: string }) {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  if (!useRestartWaits(page)) return null;
  return (
    <div className="px-3 pb-2 flex items-center gap-3 text-[11px] text-warn">
      <span>{text}</span>
      <ConfirmButton className="btn h-6 shrink-0" disabled={armed} confirmText={t("setup.compass.prio.rebootConfirm")} onConfirm={() => void run(core.reboot(), "tools.vehicle.rebooting")}>
        {t("setup.compass.prio.reboot")}
      </ConfirmButton>
    </div>
  );
}
