// Vehicle utilities from Mission Planner's tool menu: board identity, reboot,
// reboot to bootloader, safety switch, gyro and baro calibration.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { run } from "../../lib/actions";
import { core } from "../../lib/core";
import { tools, type VehicleBoard } from "../../lib/tools";
import { Header, NeedVehicle, useHasVehicle } from "./common";

const VERSION_TYPE: Record<number, string> = { 0: "dev", 64: "alpha", 128: "beta", 192: "rc", 255: "official" };

export function VehicleToolsPage() {
  const { t } = useTranslation();
  const has = useHasVehicle();
  const [info, setInfo] = useState<VehicleBoard | null>(null);
  const [armedConfirm, setArmedConfirm] = useState<string | null>(null);
  useEffect(() => {
    if (has) void tools.boardInfo().then(setInfo, () => setInfo(null));
  }, [has]);
  if (!has) return <NeedVehicle />;

  /** Actions that interrupt the vehicle need a second click. */
  const confirmed = (id: string, f: () => void) => () => {
    if (armedConfirm !== id) return setArmedConfirm(id);
    setArmedConfirm(null);
    f();
  };

  const rows: { id: string; label: string; help: string; btn: string; danger?: boolean; run: () => void }[] = [
    { id: "reboot", label: t("tools.vehicle.reboot"), help: t("tools.vehicle.rebootHelp"), btn: t("tools.vehicle.rebootBtn"), danger: true, run: () => run(core.reboot(), "tools.vehicle.rebooting") },
    {
      id: "bootloader",
      label: t("tools.vehicle.bootloader"),
      help: t("tools.vehicle.bootloaderHelp"),
      btn: t("tools.vehicle.bootloaderBtn"),
      danger: true,
      run: () => run(tools.fwDetect(30), "tools.vehicle.inBootloader"),
    },
    { id: "safetyOff", label: t("tools.vehicle.safety"), help: t("tools.vehicle.safetyHelp"), btn: t("tools.vehicle.safetyOff"), run: () => run(tools.setSafety(false), "tools.vehicle.safetyIsOff") },
    { id: "safetyOn", label: "", help: "", btn: t("tools.vehicle.safetyOn"), run: () => run(tools.setSafety(true), "tools.vehicle.safetyIsOn") },
    { id: "gyro", label: t("tools.vehicle.gyro"), help: t("tools.vehicle.gyroHelp"), btn: t("tools.vehicle.calibrate"), run: () => run(core.gyroCal(), "tools.vehicle.calDone") },
    { id: "baro", label: t("tools.vehicle.baro"), help: t("tools.vehicle.baroHelp"), btn: t("tools.vehicle.calibrate"), run: () => run(core.baroCal(), "tools.vehicle.calDone") },
  ];

  return (
    <div className="pb-8">
      <Header title={t("tools.pages.vehicle")} />
      {info && (
        <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 px-3 py-2 border-b border-line text-[11.5px] max-w-[640px]">
          <span className="text-dim">{t("tools.vehicle.version")}</span>
          <span className="num">
            {info.version} <span className="text-dim">{t(`tools.vehicle.type.${VERSION_TYPE[info.version_type] ?? "dev"}`)}</span>
          </span>
          <span className="text-dim">{t("tools.vehicle.git")}</span>
          <span className="num">{info.git || "–"}</span>
          <span className="text-dim">{t("tools.fw.boardId")}</span>
          <span className="num">
            {info.board_id} <span className="text-dim">(0x{info.board_version.toString(16).padStart(8, "0")})</span>
          </span>
          <span className="text-dim">{t("tools.vehicle.usb")}</span>
          <span className="num">
            {info.vendor_id.toString(16).padStart(4, "0")}:{info.product_id.toString(16).padStart(4, "0")}
          </span>
          <span className="text-dim">{t("tools.vehicle.uid")}</span>
          <span className="num">{info.uid ? info.uid.toString(16) : "–"}</span>
        </div>
      )}
      <div className="max-w-[640px]">
        {rows.map((r) => (
          <div key={r.id} className={`grid grid-cols-[1fr_auto] gap-x-2 items-center px-3 ${r.label ? "pt-2" : "pt-0.5"} pb-1.5 ${r.id === "safetyOff" ? "" : "border-b border-line/60"}`}>
            <div>
              {r.label && <div className="text-[12.5px]">{r.label}</div>}
              {r.help && <div className="text-[10.5px] text-dim">{r.help}</div>}
            </div>
            <button className={`btn ${armedConfirm === r.id ? "btn-danger" : ""}`} onBlur={() => setArmedConfirm(null)} onClick={r.danger ? confirmed(r.id, r.run) : r.run}>
              {armedConfirm === r.id ? t("tools.vehicle.confirm") : r.btn}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
