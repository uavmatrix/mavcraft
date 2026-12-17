// PX4 sensor calibration. PX4 detects which side the vehicle rests on by
// itself, so the flow is: start, then place (or rotate) the vehicle on each
// side shown until all six are green. Progress comes from the vehicle's own
// `[cal]` messages.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { core, type Px4CalKind } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { useApp, useVehicle } from "../../../lib/store";
import { PX4_CAL_IDLE, PX4_SIDES, px4CalBusy, SIDE_POSE, startPx4CalBridge, usePx4Cal, newPx4CalAttempt, watchPx4CalStart, type Px4Side } from "../../../lib/px4";
import { SectionTitle } from "../../../components/ParamControls";
import { Pose3D } from "../AccelPage";
import { Lead } from "../common";
import { MetaParam, usePx4MetaLoaded } from "./MetaParam";
import { OrientationPicker } from "../../../components/BoardOrientation";
import { cancelCalibration, useCalEscape } from "../../../lib/calCancel";
import { beginOnVehicle, releaseVehicle } from "../../../lib/setupVehicle";
import { fixedYawDeg } from "../../../lib/calibration";

/** Cancel for a running PX4 calibration, with its Esc hint. */
function CancelCal({ className = "" }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <span className={`flex items-center gap-2 ${className}`}>
      <button className="btn btn-ghost" onClick={() => void cancelCalibration()}>
        {t("common.cancel")}
      </button>
      <span className="kbd">Esc</span>
    </span>
  );
}

/** Esc stops whatever PX4 calibration runs while a sensor page is open. */
function usePx4CalEscape() {
  const busy = usePx4Cal((s) => px4CalBusy(s.cal));
  useCalEscape(busy);
}

/** Start a PX4 calibration and track it in `usePx4Cal`. */
export function useStartPx4Cal() {
  const { t } = useTranslation();
  const set = usePx4Cal((s) => s.set);
  useEffect(startPx4CalBridge, []);
  return async (kind: Px4CalKind) => {
    if (!(await beginOnVehicle("px4Cal"))) return;
    const attempt = newPx4CalAttempt();
    set({ ...PX4_CAL_IDLE, status: "starting", sensor: kind });
    const ok = await run(core.px4CalStart(kind));
    if (ok === undefined) {
      set({ ...PX4_CAL_IDLE });
      releaseVehicle("px4Cal");
      return;
    }
    // Accepted but never started (busy commander, no such sensor): don't stay "Starting…".
    watchPx4CalStart(attempt, () => useApp.getState().toast("error", t("setup.accel.noStart")));
  };
}

/** Sensors named by PX4 for each calibration we start. */
const SENSOR_OF: Record<Px4CalKind, string> = {
  accel: "accel",
  accel_quick: "accel",
  mag: "mag",
  gyro: "gyro",
  level: "level",
  baro: "baro",
  airspeed: "airspeed",
  esc: "esc",
};

/** The six-side flow, shared by accelerometer and compass. */
function SideCal({ kind }: { kind: "accel" | "mag" }) {
  const { t } = useTranslation();
  const cal = usePx4Cal((s) => s.cal);
  const start = useStartPx4Cal();
  const armed = useVehicle((v) => v.armed, false);
  const mine = cal.sensor === SENSOR_OF[kind] || cal.sensor === kind;
  const busy = px4CalBusy(cal);
  const running = busy && mine;
  const otherBusy = busy && !mine;
  const next: Px4Side = cal.current ?? (PX4_SIDES.find((s) => !cal.done.includes(s)) as Px4Side) ?? "down";

  const status = mine ? cal.status : "idle";
  return (
    <>
      <div className="mx-3 rounded-lg border border-line bg-panel p-3 flex gap-4 items-center">
        <div className="shrink-0 grid place-items-center w-[170px] h-[170px] rounded-md bg-bg relative">
          <Pose3D pose={SIDE_POSE[next]} size={150} />
          {running && kind === "mag" && cal.current && (
            <span className="absolute bottom-1.5 start-2 end-2 h-1 rounded-sm bg-raised overflow-hidden">
              <i className="block h-full bg-primary transition-[width]" style={{ width: `${cal.sidePct}%` }} />
            </span>
          )}
        </div>
        <div className="flex-1 min-w-0">
          {running ? (
            <>
              <small className="text-[10.5px] text-dim num">{t("setup.px4.cal.sidesDone", { n: cal.done.length, total: 6 })}</small>
              <b className="block text-[15px] mt-0.5">
                {cal.current
                  ? t(kind === "mag" ? "setup.px4.cal.rotating" : "setup.px4.cal.measuring", { side: t(`setup.px4.side.${cal.current}`) })
                  : t("setup.px4.cal.placeOn", { side: t(`setup.px4.side.${next}`) })}
              </b>
              <p className="text-[11.5px] text-muted mt-1">
                {cal.current ? t(kind === "mag" ? "setup.px4.cal.rotateHelp" : "setup.accel.hold") : t("setup.px4.cal.anySide")}
              </p>
              {cal.holdStill && <p className="text-[11px] text-warn mt-1">{t("setup.px4.cal.holdStill")}</p>}
              <div className="mt-2 h-1.5 rounded-sm bg-raised overflow-hidden">
                <i className="block h-full bg-primary transition-[width]" style={{ width: `${cal.pct}%` }} />
              </div>
              <CancelCal className="mt-2" />
            </>
          ) : status === "starting" ? (
            <>
              <p className="text-sm text-muted">{t("setup.accel.starting")}</p>
              <CancelCal className="mt-2" />
            </>
          ) : status === "done" ? (
            <>
              <b className="text-ok text-[14px]">✓ {t("setup.px4.cal.done")}</b>
              <p className="text-[11.5px] text-muted mt-1">{t("setup.px4.cal.doneHelp")}</p>
            </>
          ) : status === "failed" ? (
            <>
              <b className="text-bad text-[14px]">{t("setup.accel.failed")}</b>
              <p className="text-[11.5px] text-muted mt-1">{cal.note || t("setup.accel.failedHelp")}</p>
            </>
          ) : status === "cancelled" ? (
            <>
              <b className="text-[14px]">{t("setup.cal.stoppedTitle")}</b>
              <p className="text-[11.5px] text-muted mt-1">{t("setup.cal.nothingSaved")}</p>
            </>
          ) : (
            <p className="text-[11.5px] text-muted">{t(kind === "mag" ? "setup.px4.cal.magIntro" : "setup.px4.cal.accelIntro")}</p>
          )}
          {!running && status !== "starting" && (
            <button className="btn btn-primary mt-3" disabled={armed || otherBusy} onClick={() => start(kind)}>
              {status === "idle" ? t("setup.accel.start") : t("setup.accel.again")}
            </button>
          )}
          {armed && <p className="text-[11px] text-warn mt-2">{t("setup.disarmFirst")}</p>}
        </div>
      </div>
      <ol className="mx-3 mt-2 grid grid-cols-6 gap-1">
        {PX4_SIDES.map((side) => {
          const done = mine && (cal.done.includes(side) || cal.status === "done");
          const now = running && cal.current === side;
          return (
            <li
              key={side}
              className={`rounded-md border px-1 pt-1 pb-1.5 flex flex-col items-center ${
                now ? "border-primary bg-primary-soft" : done ? "border-ok/50" : "border-line"
              }`}
            >
              <Pose3D pose={SIDE_POSE[side]} size={44} />
              <span className={`text-[10px] text-center leading-tight ${done ? "text-ok" : now ? "text-fg" : "text-dim"}`}>
                {done ? "✓ " : ""}
                {t(`setup.px4.side.${side}`)}
              </span>
            </li>
          );
        })}
      </ol>
    </>
  );
}

/** A one-button calibration with progress, for gyro, level, baro and airspeed. */
export function QuickPx4({ kind, title, help }: { kind: Px4CalKind; title: string; help: string }) {
  const { t } = useTranslation();
  const cal = usePx4Cal((s) => s.cal);
  const start = useStartPx4Cal();
  const armed = useVehicle((v) => v.armed, false);
  const mine = cal.sensor === SENSOR_OF[kind] && (kind !== "accel_quick" || cal.status !== "idle");
  const running = mine && px4CalBusy(cal);
  // Why it failed (the vehicle's reason, or that it stopped answering) replaces the help.
  const failed = mine && cal.status === "failed";
  return (
    <div className={`rounded-md border p-2 flex flex-col gap-1 ${running ? "border-primary" : "border-line"}`}>
      <b className="text-[12px]">{title}</b>
      <span className={`text-[10.5px] leading-snug flex-1 ${failed && cal.note ? "text-bad" : "text-dim"}`}>{(running || failed) && cal.note ? cal.note : help}</span>
      {running ? (
        <>
          <div className="h-1.5 mt-1 rounded-sm bg-raised overflow-hidden">
            <i className="block h-full bg-primary transition-[width]" style={{ width: `${cal.pct}%` }} />
          </div>
          <CancelCal className="mt-1" />
        </>
      ) : (
        <div className="flex items-center gap-2 mt-1">
          <button className="btn self-start" disabled={armed || px4CalBusy(cal)} onClick={() => start(kind)}>
            {t("setup.calibrate")}
          </button>
          {mine && cal.status === "done" && <span className="text-[11px] text-ok">✓</span>}
          {mine && cal.status === "failed" && <span className="text-[11px] text-bad">{t("setup.accel.failed")}</span>}
        </div>
      )}
    </div>
  );
}

export function Px4AccelPage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  // Only with an airspeed sensor fitted (SYS_HAS_NUM_ASPD, 0 on a multicopter):
  // SENS_DPRES_OFF exists in every PX4 build.
  const hasAirspeed = useApp((s) => s.params.SENS_DPRES_OFF !== undefined && (s.params.SYS_HAS_NUM_ASPD?.value ?? 1) > 0);
  usePx4CalEscape();
  return (
    <div>
      <SectionTitle>{t("setup.accel.title")}</SectionTitle>
      <Lead>{t("setup.px4.cal.accelLead")}</Lead>
      <SideCal kind="accel" />
      <SectionTitle>{t("setup.accel.quick")}</SectionTitle>
      <div className="px-3 grid grid-cols-2 gap-2">
        <QuickPx4 kind="level" title={t("setup.px4.cal.level")} help={t("setup.px4.cal.levelHelp")} />
        <QuickPx4 kind="gyro" title={t("setup.accel.gyro")} help={t("setup.accel.gyroHelp")} />
        <QuickPx4 kind="baro" title={t("setup.accel.baro")} help={t("setup.accel.baroHelp")} />
        {hasAirspeed && <QuickPx4 kind="airspeed" title={t("setup.px4.cal.airspeed")} help={t("setup.px4.cal.airspeedHelp")} />}
      </div>
      <SectionTitle>{t("setup.px4.cal.trim")}</SectionTitle>
      <MetaParam name="SENS_BOARD_X_OFF" label={t("setup.px4.cal.trimRoll")} />
      <MetaParam name="SENS_BOARD_Y_OFF" label={t("setup.px4.cal.trimPitch")} />
    </div>
  );
}

export function Px4CompassPage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  // Text, not a number: an empty field must not be sent as heading 0 (north).
  const [yaw, setYaw] = useState("");
  const [busy, setBusy] = useState(false);
  usePx4CalEscape();
  const mags = [0, 1, 2, 3].filter((i) => (params[`CAL_MAG${i}_ID`]?.value ?? 0) !== 0);
  return (
    <div>
      <SectionTitle>{t("setup.compass.title")}</SectionTitle>
      <Lead>{t("setup.px4.cal.magLead")}</Lead>
      <SideCal kind="mag" />

      <SectionTitle>{t("setup.px4.cal.compasses")}</SectionTitle>
      {mags.length === 0 && <p className="px-3 text-[11.5px] text-dim">{t("setup.px4.cal.noCompass")}</p>}
      {mags.map((i) => (
        <div key={i} className="border-b border-line/60">
          <div className="px-3 pt-1.5 text-[11px] text-dim">
            {t("setup.px4.cal.compassN", { n: i + 1 })} · <span className="num">{params[`CAL_MAG${i}_ID`].value}</span>
            {" · "}
            <span className="num">
              {["X", "Y", "Z"].map((a) => (params[`CAL_MAG${i}_${a}OFF`]?.value ?? 0).toFixed(3)).join(" / ")}
            </span>
          </div>
          <OrientationPicker name={`CAL_MAG${i}_ROT`} label={t("setup.orientation")} px4Meta extra={[{ v: -1, label: t("setup.boardOrient.internal") }]} help={t("setup.boardOrient.compassHelp")} />
          <MetaParam name={`CAL_MAG${i}_PRIO`} label={t("setup.px4.cal.priority")} />
        </div>
      ))}

      <SectionTitle>{t("setup.compass.large")}</SectionTitle>
      <Lead>{t("setup.px4.cal.fixedYawHelp")}</Lead>
      <div className="px-3 flex items-center gap-2">
        <input className="input h-7 w-[80px] num text-end" inputMode="decimal" placeholder="0–359" value={yaw} onChange={(e) => setYaw(e.target.value)} />
        <span className="text-xs text-dim">°</span>
        <button
          className="btn"
          disabled={armed || busy}
          onClick={async () => {
            const v = fixedYawDeg(yaw);
            if (v === null) return useApp.getState().toast("warn", t("setup.compass.yawRange"));
            setBusy(true);
            await run(core.magCalFixedYaw(v), "setup.compass.fixedDone");
            setBusy(false);
          }}
        >
          {busy ? t("setup.working") : t("setup.calibrate")}
        </button>
      </div>
    </div>
  );
}

/** Progress of the PX4 ESC calibration (shown on the ESC page). */
export function usePx4EscCal() {
  const { t } = useTranslation();
  const cal = usePx4Cal((s) => s.cal);
  const start = useStartPx4Cal();
  const armed = useVehicle((v) => v.armed, false);
  const mine = cal.sensor === "esc";
  const running = mine && px4CalBusy(cal);
  useCalEscape(running);
  const step = !running ? 0 : cal.battery === "none" ? 1 : cal.battery === "connect" ? 2 : 3;
  return { cal, mine, running, step, armed, start: () => start("esc"), t };
}
