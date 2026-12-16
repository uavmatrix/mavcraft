// Vehicle utilities from Mission Planner's tool menu and its hidden temp
// screen: board identity, reboot, reboot to bootloader, bootloader update,
// safety switch, gyro and baro calibration, marking calibration valid after a
// parameter restore, the SYS_STATUS sensor grid and decoded sensor ids.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { run } from "../../lib/actions";
import { core } from "../../lib/core";
import { decodeDevId } from "../../lib/compassPriority";
import { devIdRows, describeDevId, validDevId, type SensorClass } from "../../lib/devId";
import { sensorRows, type SensorState } from "../../lib/sensorHealth";
import { guard } from "../../lib/safety";
import { useApp } from "../../lib/store";
import { tools, type VehicleBoard } from "../../lib/tools";
import { BaroSection } from "./BaroSection";
import { Header, NeedVehicle, useHasVehicle } from "./common";

const VERSION_TYPE: Record<number, string> = { 0: "dev", 64: "alpha", 128: "beta", 192: "rc", 255: "official" };

export function VehicleToolsPage() {
  const { t } = useTranslation();
  const has = useHasVehicle();
  const [info, setInfo] = useState<VehicleBoard | null>(null);
  const [armedConfirm, setArmedConfirm] = useState<string | null>(null);
  const ardupilot = useApp((s) => s.t?.firmware) === "ardupilot";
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

  const rows: { id: string; label: string; help: string; btn: string; danger?: boolean; ap?: boolean; run: () => void }[] = [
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
    {
      id: "forceAccel",
      label: t("tools.vehicle.forceCal"),
      help: t("tools.vehicle.forceCalHelp"),
      btn: t("tools.vehicle.forceAccel"),
      ap: true,
      run: () => void guard({ kind: "forceCal" }, () => run(tools.forceCalSave(true, false), "tools.vehicle.forceAccelDone")),
    },
    { id: "forceCompass", label: "", help: "", btn: t("tools.vehicle.forceCompass"), ap: true, run: () => void guard({ kind: "forceCal" }, () => run(tools.forceCalSave(false, true), "tools.vehicle.forceCompassDone")) },
    {
      id: "flashBl",
      label: t("tools.vehicle.flashBl"),
      help: t("tools.vehicle.flashBlHelp"),
      btn: t("tools.vehicle.flashBlBtn"),
      danger: true,
      ap: true,
      run: () => void guard({ kind: "bootloader" }, () => run(tools.flashBootloader(), "tools.vehicle.flashBlDone")),
    },
  ];
  /** Rows whose button continues the row above (no label, no divider above). */
  const joined = (id: string) => id === "safetyOff" || id === "forceAccel";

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
        {rows.filter((r) => !r.ap || ardupilot).map((r) => (
          <div key={r.id} className={`grid grid-cols-[1fr_auto] gap-x-2 items-center px-3 ${r.label ? "pt-2" : "pt-0.5"} pb-1.5 ${joined(r.id) ? "" : "border-b border-line/60"}`}>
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
      <BaroSection />
      <SensorGrid />
      {ardupilot && <SensorIds />}
    </div>
  );
}

const TONE: Record<SensorState, string> = {
  ok: "bg-ok/15 text-ok",
  bad: "bg-bad/20 text-bad",
  off: "bg-raised text-muted",
  absent: "text-dim",
};

/** SYS_STATUS: present, enabled and healthy for every sensor bit. */
function SensorGrid() {
  const { t } = useTranslation();
  const present = useApp((s) => s.t?.sensors_present ?? 0);
  const enabled = useApp((s) => s.t?.sensors_enabled ?? 0);
  const health = useApp((s) => s.t?.sensors_health ?? 0);
  const [showAll, setShowAll] = useState(false);
  const rows = useMemo(() => sensorRows(present, enabled, health), [present, enabled, health]);
  const shown = showAll ? rows : rows.filter((r) => r.present);
  const yes = (b: boolean) => (b ? t("tools.vehicle.sensors.yes") : t("tools.vehicle.sensors.no"));
  return (
    <section className="mt-3">
      <div className="flex items-center gap-2 px-3 h-8 border-b border-line">
        <h3 className="text-[12px] font-semibold me-auto">{t("tools.vehicle.sensors.title")}</h3>
        <label className="flex items-center gap-1.5 text-[11px] text-muted">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
          {t("tools.vehicle.sensors.showAll")}
        </label>
      </div>
      <p className="px-3 pt-1.5 text-[10.5px] text-dim max-w-[640px]">{t("tools.vehicle.sensors.help")}</p>
      {shown.length === 0 ? (
        <p className="px-3 py-2 text-[11px] text-dim">{t("tools.vehicle.sensors.none")}</p>
      ) : (
        <div className="px-3 pt-1.5 grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-x-4 max-w-[960px]">
          {shown.map((r) => (
            <div key={r.bit} className={`grid grid-cols-[1fr_44px_44px_52px] items-center gap-x-1 h-[22px] px-1.5 text-[11px] border-b border-line/40 ${r.state === "bad" ? "bg-bad/5" : ""}`}>
              <span className={`truncate ${r.state === "absent" ? "text-dim" : ""}`}>{t(`tools.vehicle.sensors.bit.${r.key}`)}</span>
              <span className={`text-center ${r.present ? "text-muted" : "text-dim"}`} title={t("tools.vehicle.sensors.present")}>
                {yes(r.present)}
              </span>
              <span className={`text-center ${r.enabled ? "text-muted" : "text-dim"}`} title={t("tools.vehicle.sensors.enabled")}>
                {yes(r.enabled)}
              </span>
              <span className={`text-center rounded-sm px-1 ${TONE[r.state]}`} title={t("tools.vehicle.sensors.health")}>
                {r.state === "absent" ? "–" : r.state === "off" ? t("tools.vehicle.sensors.off") : r.healthy ? t("tools.vehicle.sensors.ok") : t("tools.vehicle.sensors.bad")}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

const CLASSES: SensorClass[] = ["imu", "compass", "baro", "airspeed"];

/** The sensor chips the autopilot found (from its *_ID parameters), and a decoder for any id. */
function SensorIds() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const rows = useMemo(() => devIdRows(params, t), [params, t]);
  const [id, setId] = useState("");
  const [cls, setCls] = useState<SensorClass>("imu");
  const n = Number(id.trim());
  const decoded = id.trim() && validDevId(n) ? describeDevId(n, cls, t) : null;
  const d = decoded ? decodeDevId(n) : null;
  return (
    <section className="mt-3 max-w-[640px]">
      <div className="flex items-center px-3 h-8 border-b border-line">
        <h3 className="text-[12px] font-semibold">{t("tools.vehicle.ids.title")}</h3>
      </div>
      {rows.length === 0 ? (
        <p className="px-3 py-2 text-[11px] text-dim">{t("tools.vehicle.ids.none")}</p>
      ) : (
        <table className="w-full text-[11px]">
          <tbody>
            {rows.map((r) => (
              <tr key={r.param} className="border-b border-line/40">
                <td className="px-3 py-0.5 text-dim w-[90px]">{t(`tools.vehicle.ids.cls.${r.cls}`)}</td>
                <td className="py-0.5 num w-[150px]">{r.param}</td>
                <td className="py-0.5">{r.text}</td>
                <td className="px-3 py-0.5 num text-dim text-end">{r.id}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="px-3 pt-2 flex items-center gap-2 text-[11px]">
        <label htmlFor="devid-input" className="text-muted">
          {t("tools.vehicle.ids.decode")}
        </label>
        <input id="devid-input" className="input h-[22px] w-[110px] num" value={id} placeholder="97539" onChange={(e) => setId(e.target.value)} />
        <select className="input h-[22px]" aria-label={t("tools.vehicle.ids.kind")} value={cls} onChange={(e) => setCls(e.target.value as SensorClass)}>
          {CLASSES.map((c) => (
            <option key={c} value={c}>
              {t(`tools.vehicle.ids.cls.${c}`)}
            </option>
          ))}
        </select>
        {decoded && (
          <span className="truncate">
            {decoded}
            {d && <span className="text-dim num"> · 0x{d.id.toString(16).toUpperCase()}</span>}
          </span>
        )}
        {id.trim() && !decoded && <span className="text-dim">{t("tools.vehicle.ids.invalid")}</span>}
      </div>
    </section>
  );
}
