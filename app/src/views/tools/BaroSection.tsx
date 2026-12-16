// Barometer and QNH on Tools > Vehicle: live pressure, pressure altitude, the
// altitude for a local QNH, and correcting baro drift on a long flight
// (ArduPilot BARO_ALT_OFFSET; PX4 takes the QNH itself as SENS_BARO_QNH).
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { run } from "../../lib/actions";
import { baroAltitude, driftOffset, qnhToHpa, STD_HPA, validQnh } from "../../lib/baro";
import { core } from "../../lib/core";
import { guard } from "../../lib/safety";
import { useApp } from "../../lib/store";
import { fmtUnit, useUnits } from "../../lib/units";

const OFFSET = "BARO_ALT_OFFSET";
const PX4_QNH = "SENS_BARO_QNH";

export function BaroSection() {
  const { t } = useTranslation();
  useUnits();
  const fw = useApp((s) => s.t?.firmware);
  const hpa = useApp((s) => s.t?.press_abs ?? 0);
  const temp = useApp((s) => s.t?.press_temp ?? 0);
  // The GPS receiver's own MSL altitude, not alt_msl (VFR_HUD), which may come
  // from the very barometer being checked.
  const msl = useApp((s) => (s.t?.has_gps_alt && s.t.gps_alt !== undefined ? s.t.gps_alt : null));
  const offset = useApp((s) => s.params[OFFSET]?.value);
  const px4Qnh = useApp((s) => s.params[PX4_QNH]?.value);
  const [qnhText, setQnhText] = useState("");
  const [thenText, setThenText] = useState("");
  const qnh = qnhToHpa(Number(qnhText.replace(",", ".")));
  const then = qnhToHpa(Number(thenText.replace(",", ".")));
  const haveQnh = qnhText.trim() !== "" && validQnh(qnh);
  const haveThen = thenText.trim() !== "" && validQnh(then);
  const live = hpa > 0;
  const drift = live && haveQnh && haveThen ? driftOffset(hpa, then, qnh) : null;

  const write = (name: string, value: number) =>
    guard({ kind: "params", count: 1 }, () => run(core.setParam(name, value), "params.saved", { name, value: Math.round(value * 100) / 100 }));

  const row = "grid grid-cols-[200px_1fr] gap-x-3 items-center px-3 min-h-[24px] text-[11.5px]";
  return (
    <section className="mt-3 max-w-[640px]">
      <div className="flex items-center px-3 h-8 border-b border-line">
        <h3 className="text-[12px] font-semibold">{t("tools.vehicle.baroQnh.title")}</h3>
      </div>
      <p className="px-3 pt-1.5 pb-1 text-[10.5px] text-dim">{t("tools.vehicle.baroQnh.help")}</p>
      <div className={row}>
        <span className="text-dim">{t("tools.vehicle.baroQnh.pressure")}</span>
        <span className="num">{live ? `${hpa.toFixed(2)} hPa · ${fmtUnit("temp", temp)}` : t("tools.vehicle.baroQnh.noPressure")}</span>
      </div>
      <div className={row}>
        <span className="text-dim">{t("tools.vehicle.baroQnh.pressureAlt")}</span>
        <span className="num">{live ? fmtUnit("alt", baroAltitude(hpa, STD_HPA), 0) : "–"}</span>
      </div>
      <div className={row}>
        <span className="text-dim">{t("tools.vehicle.baroQnh.qnh")}</span>
        <span className="flex items-center gap-2">
          <input className="input h-[22px] w-[90px] num" value={qnhText} placeholder="1013" onChange={(e) => setQnhText(e.target.value)} />
          <span className="text-dim">{t("tools.vehicle.baroQnh.qnhUnits")}</span>
          {qnhText.trim() !== "" && !haveQnh && <span className="text-warn">{t("tools.vehicle.baroQnh.badQnh")}</span>}
        </span>
      </div>
      <div className={row}>
        <span className="text-dim">{t("tools.vehicle.baroQnh.qnhAlt")}</span>
        <span className="num">
          {live && haveQnh ? fmtUnit("alt", baroAltitude(hpa, qnh), 0) : "–"}
          {msl !== null && <span className="text-dim"> · {t("tools.vehicle.baroQnh.gpsMsl", { alt: fmtUnit("alt", msl, 0) })}</span>}
        </span>
      </div>
      {fw === "px4" && (
        <div className={row}>
          <span className="text-dim">{t("tools.vehicle.baroQnh.px4Qnh")}</span>
          <span className="flex items-center gap-2">
            <span className="num">{px4Qnh === undefined ? "–" : `${px4Qnh.toFixed(1)} hPa`}</span>
            <button className="btn h-[22px]" disabled={!haveQnh} onClick={() => void write(PX4_QNH, Math.round(qnh * 10) / 10)}>
              {t("tools.vehicle.baroQnh.sendQnh")}
            </button>
          </span>
        </div>
      )}
      {fw === "ardupilot" && offset !== undefined && (
        <>
          <div className={`${row} mt-1 pt-1 border-t border-line/60`}>
            <span className="text-dim">{t("tools.vehicle.baroQnh.offset")}</span>
            <span className="flex items-center gap-2">
              <span className="num">{fmtUnit("alt", offset, 1)}</span>
              {offset !== 0 && (
                <button className="btn btn-ghost h-[22px]" onClick={() => void write(OFFSET, 0)}>
                  {t("tools.vehicle.baroQnh.resetOffset")}
                </button>
              )}
            </span>
          </div>
          <div className={row}>
            <span className="text-dim">{t("tools.vehicle.baroQnh.qnhThen")}</span>
            <span className="flex items-center gap-2">
              <input className="input h-[22px] w-[90px] num" value={thenText} placeholder="1015" onChange={(e) => setThenText(e.target.value)} />
              <span className="text-dim">{t("tools.vehicle.baroQnh.qnhThenHelp")}</span>
            </span>
          </div>
          <div className={row}>
            <span className="text-dim">{t("tools.vehicle.baroQnh.correction")}</span>
            <span className="flex items-center gap-2">
              <span className="num">{drift === null ? "–" : fmtUnit("alt", drift, 1)}</span>
              <button className="btn h-[22px]" disabled={drift === null} onClick={() => drift !== null && void write(OFFSET, Math.round(drift * 10) / 10)}>
                {t("tools.vehicle.baroQnh.apply")}
              </button>
            </span>
          </div>
          <p className="px-3 pt-0.5 text-[10.5px] text-dim">{t("tools.vehicle.baroQnh.offsetHelp")}</p>
        </>
      )}
    </section>
  );
}
