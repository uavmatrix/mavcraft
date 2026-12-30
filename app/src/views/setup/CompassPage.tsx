// Compass calibration: onboard calibration with live progress per compass, a
// sphere coverage map, fit quality and offsets; and large-vehicle calibration.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { core, isCoreError, type MagProgress, type MagReport } from "../../lib/core";
import { run } from "../../lib/actions";
import { fitnessGrade, fixedYawDeg, magFailed, magNeedsAccept, maskBits, MAG_SUCCESS, useCal } from "../../lib/calibration";
import { useApp, useVehicle } from "../../lib/store";
import { ParamSeg, SectionTitle } from "../../components/ParamControls";
import { OrientationPicker } from "../../components/BoardOrientation";
import { Lead } from "./common";
import { cancelCalibration, useCalEscape } from "../../lib/calCancel";
import { compassOrder } from "../../lib/compassPriority";
import { CompassOrder, useCompassReboot } from "./CompassOrder";
import { ConfirmButton } from "../../components/VehicleActions";
import { noteCompassCal, useCompassCalReboot } from "../../lib/compassReboot";
import { shownSysid } from "../../lib/fleet";
import { beginOnVehicle } from "../../lib/setupVehicle";

const COMPASSES = [
  { id: 0, use: "COMPASS_USE", ofs: "COMPASS_OFS", orient: "COMPASS_ORIENT", ext: "COMPASS_EXTERNAL" },
  { id: 1, use: "COMPASS_USE2", ofs: "COMPASS_OFS2", orient: "COMPASS_ORIENT2", ext: "COMPASS_EXTERN2" },
  { id: 2, use: "COMPASS_USE3", ofs: "COMPASS_OFS3", orient: "COMPASS_ORIENT3", ext: "COMPASS_EXTERN3" },
];

export function CompassPage() {
  const { t } = useTranslation();
  const mag = useCal((s) => s.mag);
  const setCal = useCal((s) => s.set);
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  const heading = useVehicle((v) => v.heading, 0);
  const [yaw, setYaw] = useState("");
  const [busy, setBusy] = useState(false);
  const present = COMPASSES.filter((c) => params[c.use] !== undefined);
  // With a priority list, Use is switched there, next to the compass it belongs to.
  const hasOrder = compassOrder(params) !== null;
  const ids = Array.from(new Set([...present.map((c) => c.id), ...Object.keys(mag.progress).map(Number)])).sort();
  const reports = Object.values(mag.reports);
  const needsAccept = magNeedsAccept(mag);
  const { rebooting, reboot } = useCompassReboot();
  const sysid = useApp((s) => s.t?.sysid ?? 0);
  // Not over the Accept button: a reboot before it drops the results.
  const waits = useCompassCalReboot((s) => s.sysids.includes(sysid)) && !mag.running && !needsAccept;
  // Results waiting for Accept keep the drone held (lib/setupVehicle.ts), so
  // Accept can't go to another one. Leaving the page drops them, and the hold.
  useEffect(
    () => () => {
      const m = useCal.getState().mag;
      if (magNeedsAccept(m)) useCal.getState().set({ mag: { ...m, reports: {}, progress: {} } });
    },
    [],
  );
  const accept = async () => {
    const ok = await run(core.magCalAccept(0).then(() => true), "setup.compass.saved");
    if (!ok) return;
    // Saved: the results are kept on screen as saved, and the drone is let go.
    const m = useCal.getState().mag;
    const saved = Object.fromEntries(Object.entries(m.reports).map(([id, r]) => [id, { ...r, autosaved: true }]));
    useCal.getState().set({ mag: { ...m, reports: saved } });
  };

  const start = async () => {
    if (!(await beginOnVehicle("compass"))) return;
    setCal({ mag: { ...mag, running: true, progress: {}, reports: {} } });
    const target = shownSysid();
    const ok = await run(
      core.magCalStart(0, mag.autosave).then(
        () => true,
        // Its answers got lost but it is sending progress: it did start.
        (e) => (isCoreError(e) && e.code === "timeout" && Object.keys(useCal.getState().mag.progress).length > 0 ? true : Promise.reject(e)),
      ),
    );
    if (!ok) setCal({ mag: { ...useCal.getState().mag, running: false } });
    else if (target !== null) noteCompassCal(target);
  };
  useCalEscape(mag.running);
  const fixedYaw = async () => {
    const v = fixedYawDeg(yaw);
    if (v === null) return useApp.getState().toast("warn", t("setup.compass.yawRange"));
    setBusy(true);
    await run(core.magCalFixedYaw(v), "setup.compass.fixedDone");
    setBusy(false);
  };

  return (
    <div>
      {hasOrder && <SectionTitle>{t("setup.pages.compass")}</SectionTitle>}
      <CompassOrder />
      <SectionTitle>{t("setup.compass.title")}</SectionTitle>
      <Lead>{t("setup.compass.lead")}</Lead>
      <div className="mx-3 rounded-lg border border-line bg-panel p-3">
        <div className="flex items-center gap-2">
          {!mag.running ? (
            <button className="btn btn-primary" disabled={armed} onClick={start}>
              {reports.length ? t("setup.compass.again") : t("setup.compass.start")}
            </button>
          ) : (
            <>
              <button className="btn" onClick={() => void cancelCalibration()}>
                {t("common.cancel")}
              </button>
              <span className="kbd">Esc</span>
            </>
          )}
          <label className="flex items-center gap-1.5 text-[11.5px] text-muted ms-1">
            <input
              type="checkbox"
              checked={mag.autosave}
              disabled={mag.running}
              onChange={(e) => setCal({ mag: { ...mag, autosave: e.target.checked } })}
            />
            {t("setup.compass.autosave")}
          </label>
          {needsAccept && (
            <button className="btn btn-primary ms-auto" onClick={() => void accept()}>
              {t("setup.compass.accept")}
            </button>
          )}
        </div>
        {armed && <p className="text-[11px] text-warn mt-2">{t("setup.disarmFirst")}</p>}
        {mag.running && <p className="text-[11.5px] text-muted mt-2">{t("setup.compass.rotate")}</p>}
        <div className="mt-2 flex flex-col gap-2">
          {ids.map((id) => (
            <CompassRow key={id} id={id} progress={mag.progress[id]} report={mag.reports[id]} running={mag.running} />
          ))}
        </div>
        {(waits || rebooting) && (
          <div className="mt-2 flex items-center gap-2 border-t border-line pt-2" data-testid="compass-cal-reboot">
            <span className="text-[11.5px] text-warn me-auto">{t(rebooting ? "setup.compass.prio.rebooting" : "setup.compass.rebootToArm")}</span>
            <ConfirmButton className="btn h-6 shrink-0" disabled={armed || rebooting} confirmText={t("setup.compass.prio.rebootConfirm")} onConfirm={() => void reboot()}>
              {rebooting ? t("setup.working") : t("setup.compass.prio.reboot")}
            </ConfirmButton>
          </div>
        )}
      </div>

      <SectionTitle>{t("setup.compass.compasses")}</SectionTitle>
      {present.map((c) => (
        <div key={c.id}>
          {!hasOrder && (
          <ParamSeg
            name={c.use}
            label={t("setup.compass.useN", { n: c.id + 1 })}
            help={offsetText(params, c.ofs)}
            options={[
              { v: 1, label: t("setup.on") },
              { v: 0, label: t("setup.off") },
            ]}
          />
          )}
          <OrientationPicker
            name={c.orient}
            label={t("setup.compass.orientN", { n: c.id + 1 })}
            help={hasOrder ? offsetText(params, c.ofs) : t("setup.boardOrient.compassHelp")}
          />
        </div>
      ))}

      <SectionTitle>{t("setup.compass.large")}</SectionTitle>
      <Lead>{t("setup.compass.largeHelp")}</Lead>
      <div className="px-3 flex items-center gap-1.5">
        <input className="input w-20 num text-end" placeholder="0–359" value={yaw} onChange={(e) => setYaw(e.target.value)} />
        <span className="text-xs text-dim">°</span>
        <button className="btn btn-ghost" onClick={() => setYaw(String(Math.round(heading) % 360))}>
          {t("setup.compass.useHeading", { hdg: Math.round(heading) })}
        </button>
        <button className="btn ms-auto" disabled={armed || busy || mag.running} onClick={fixedYaw}>
          {busy ? t("setup.working") : t("setup.calibrate")}
        </button>
      </div>
    </div>
  );
}

function offsetText(params: Record<string, { value: number }>, prefix: string) {
  const v = ["X", "Y", "Z"].map((a) => params[`${prefix}_${a}`]?.value);
  if (v.some((x) => x === undefined)) return undefined;
  return `${v.map((x) => Math.round(x!)).join(" / ")} mG`;
}

function CompassRow({ id, progress, report, running }: { id: number; progress?: MagProgress; report?: MagReport; running: boolean }) {
  const { t } = useTranslation();
  const done = report && report.status === MAG_SUCCESS;
  const failed = report && magFailed(report.status);
  const pctDone = done ? 100 : (progress?.pct ?? 0);
  const grade = report && done ? fitnessGrade(report.fitness) : null;
  return (
    <div className="grid grid-cols-[64px_1fr_auto] gap-x-3 items-center">
      <SphereMap mask={progress?.mask} full={!!done} />
      <div className="min-w-0">
        <div className="flex items-baseline gap-2">
          <b className="text-[12px]">{t("setup.compass.n", { n: id + 1 })}</b>
          <span className="text-[10.5px] text-dim">
            {failed
              ? t("setup.compass.failedStatus", { code: report!.status })
              : done
                ? t(report!.autosaved ? "setup.compass.savedStatus" : "setup.compass.doneStatus")
                : progress
                  ? t(progress.status === 3 ? "setup.compass.step2" : "setup.compass.step1") +
                    (progress.attempt > 1 ? ` · ${t("setup.compass.attempt", { n: progress.attempt })}` : "")
                  : running
                    ? t("setup.compass.waiting")
                    : ""}
          </span>
          <span className="ms-auto num text-[11px]">{pctDone}%</span>
        </div>
        <div className="h-1.5 mt-1 rounded-sm bg-raised overflow-hidden">
          <div
            className={`h-full rounded-sm ${failed ? "bg-bad" : done ? "bg-ok" : "bg-primary"}`}
            style={{ width: `${pctDone}%`, transition: "width 120ms linear" }}
          />
        </div>
        {report && done && (
          <div className="mt-1 text-[10.5px] text-dim num">
            {t("setup.compass.offsets")} {report.offsets.map((o) => Math.round(o)).join(" / ")}
          </div>
        )}
      </div>
      <div className="text-end w-[76px]">
        {grade && (
          <>
            <b className={`block text-[12px] ${grade === "good" ? "text-ok" : grade === "ok" ? "text-warn" : "text-bad"}`}>
              {t(`setup.compass.fit.${grade}`)}
            </b>
            <span className="text-[10px] text-dim num">{report!.fitness.toFixed(1)} mG</span>
          </>
        )}
      </div>
    </div>
  );
}

/** The 80 sphere sectors ArduPilot tracks, drawn as 8 latitude rings of 10.
 *  Filled sectors are the directions the vehicle has already pointed. */
function SphereMap({ mask, full }: { mask?: number[]; full: boolean }) {
  const filled = mask ? maskBits(mask) : 0;
  const cells = [];
  for (let k = 0; k < 80; k++) {
    const on = full || (mask ? (mask[k >> 3] & (1 << (k & 7))) !== 0 : false);
    const ring = Math.floor(k / 10);
    const col = k % 10;
    // Rings near the poles are narrower, like a globe.
    const r = Math.sin(((ring + 0.5) / 8) * Math.PI);
    const w = 6 * r;
    cells.push(
      <rect
        key={k}
        x={32 + (col - 5) * w + 0.4}
        y={4 + ring * 7}
        width={Math.max(1, w - 0.8)}
        height={6}
        rx={1}
        className={on ? "fill-primary" : "fill-raised"}
      />,
    );
  }
  return (
    <svg width={64} height={60} viewBox="0 0 64 60" aria-label={`${filled}/80`}>
      {cells}
    </svg>
  );
}
