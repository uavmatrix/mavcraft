// Accelerometer calibration: the guided 6-position flow with a 3D pose prompt,
// plus level trim, one-position calibration, gyro and barometer.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../lib/core";
import { run } from "../../lib/actions";
import { ACCEL_POSES, POSE_TRANSFORM, POSE_UPRIGHT, poseMatches, useCal, type AccelPose } from "../../lib/calibration";
import { useApp, useVehicle } from "../../lib/store";
import { cancelCalibration, useCalEscape } from "../../lib/calCancel";
import { SectionTitle } from "../../components/ParamControls";
import { Lead } from "./common";
import { beginOnVehicle } from "../../lib/setupVehicle";

/** A small drone drawn in CSS 3D, turned into `pose` and standing on a patch
 *  of ground, so which way is down is never in doubt. Orange top, grey belly,
 *  an arrow at the nose on both faces. Seen from behind and above. */
export function Pose3D({ pose, size = 150 }: { pose: AccelPose; size?: number }) {
  const s = size;
  const arm = s * 0.36;
  const face = (top: boolean): React.CSSProperties => ({
    position: "absolute",
    inset: 0,
    transform: `translateZ(${top ? 3 : -3}px)${top ? "" : " rotateY(180deg)"}`,
    backfaceVisibility: "hidden",
  });
  const drawFace = ({ top }: { top: boolean }) => (
    <div style={face(top)}>
      {[45, 135, 225, 315].map((a) => (
        <div
          key={a}
          className={top ? "bg-primary/25 border-primary/70" : "bg-raised border-line"}
          style={{
            position: "absolute",
            left: s / 2 + Math.sin((a * Math.PI) / 180) * arm - s * 0.13,
            top: s / 2 - Math.cos((a * Math.PI) / 180) * arm - s * 0.13,
            width: s * 0.26,
            height: s * 0.26,
            borderRadius: "50%",
            borderWidth: 1.5,
          }}
        />
      ))}
      <div
        className={top ? "bg-primary" : "bg-dim"}
        style={{ position: "absolute", left: s * 0.36, top: s * 0.3, width: s * 0.28, height: s * 0.4, borderRadius: 6 }}
      />
      {/* On the belly too, so nose down (belly to the camera) shows the nose. */}
      <div
        style={{
          position: "absolute",
          left: s / 2 - s * 0.07,
          top: s * 0.12,
          width: 0,
          height: 0,
          borderLeft: `${s * 0.07}px solid transparent`,
          borderRight: `${s * 0.07}px solid transparent`,
          borderBottom: `${s * 0.12}px solid ${top ? "var(--fg)" : "var(--primary)"}`,
        }}
      />
    </div>
  );
  // On an edge the body reaches arm·sin45° + motor radius from its centre;
  // lying flat, only its thickness.
  const lift = POSE_UPRIGHT[pose] ? s * 0.39 : 4;
  return (
    <div style={{ width: s, height: s, perspective: s * 5 }} className="relative">
      <div
        style={{
          position: "absolute",
          inset: 0,
          transformStyle: "preserve-3d",
          transform: `scale(0.78) translateY(${s * 0.2}px) rotateX(58deg) rotateZ(-32deg)`,
        }}
      >
        <div
          aria-hidden
          className="border border-line"
          style={{
            position: "absolute",
            inset: -s * 0.08,
            borderRadius: s * 0.08,
            background: "radial-gradient(circle, rgb(0 0 0 / 0.45) 0 22%, transparent 55%), var(--raised)",
            opacity: 0.85,
          }}
        />
        <div
          style={{
            position: "absolute",
            inset: 0,
            transformStyle: "preserve-3d",
            transform: `translateZ(${lift}px) ${POSE_TRANSFORM[pose]}`,
            transition: "transform 650ms cubic-bezier(.3,.7,.3,1)",
          }}
        >
          {drawFace({ top: true })}
          {drawFace({ top: false })}
        </div>
      </div>
    </div>
  );
}

export function AccelPage() {
  const { t } = useTranslation();
  const accel = useCal((s) => s.accel);
  const setCal = useCal((s) => s.set);
  const armed = useVehicle((v) => v.armed, false);
  const roll = useVehicle((v) => v.roll, 0);
  const pitch = useVehicle((v) => v.pitch, 0);
  const offs = useApp((s) => s.params.INS_ACCOFFS_X?.value);
  const [busy, setBusy] = useState<string | null>(null);

  // No first position within 5 s: the vehicle didn't start.
  useEffect(() => {
    if (accel.status !== "starting") return;
    const id = setTimeout(() => {
      const a = useCal.getState().accel;
      if (a.status === "starting") {
        setCal({ accel: { ...a, status: "idle" } });
        useApp.getState().toast("error", t("setup.accel.noStart"));
      }
    }, 5000);
    return () => clearTimeout(id);
  }, [accel.status, setCal, t]);

  const pose: AccelPose = accel.status === "running" ? ACCEL_POSES[accel.pos - 1] : "level";
  const waiting = accel.status === "running" && accel.confirmed === accel.pos;

  const start = async () => {
    // Names the drone first (two or more connected) and keeps MavCraft on it until it ends.
    if (!(await beginOnVehicle("accel"))) return;
    setCal({ accel: { status: "starting", pos: 0, confirmed: 0 } });
    const ok = await run(core.accelCalStart("full"));
    if (ok === undefined) setCal({ accel: { status: "idle", pos: 0, confirmed: 0 } });
  };
  const next = () => {
    if (accel.status !== "running" || waiting) return;
    setCal({ accel: { status: "running", pos: accel.pos, confirmed: accel.pos, confirmedAt: Date.now(), resent: 0 } });
    void run(core.accelCalNext(accel.pos));
  };
  const once = async (key: "level" | "simple" | "gyro" | "baro", send: () => Promise<void>, ok: string) => {
    if (!(await beginOnVehicle(key, false))) return;
    setBusy(key);
    await run(send(), ok);
    setBusy(null);
  };

  // Esc stops it (asks first: ArduPilot needs a reboot to drop it).
  useCalEscape(accel.status === "running" || accel.status === "starting");

  // Enter or Space confirms the position.
  useEffect(() => {
    if (accel.status !== "running") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === "Enter" || e.key === " ") && !(e.target instanceof HTMLInputElement)) {
        e.preventDefault();
        next();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const running = accel.status === "running" || accel.status === "starting" || accel.status === "cancelling";
  return (
    <div>
      <SectionTitle>{t("setup.accel.title")}</SectionTitle>
      <Lead>{t("setup.accel.lead")}</Lead>
      <div className="mx-3 rounded-lg border border-line bg-panel p-3 flex gap-4 items-center">
        <div className="shrink-0 grid place-items-center w-[170px] h-[170px] rounded-md bg-bg">
          <Pose3D pose={pose} size={150} />
        </div>
        <div className="flex-1 min-w-0">
          {accel.status === "running" ? (
            <>
              <small className="text-[10.5px] text-dim num">{t("setup.accel.stepOf", { n: accel.pos, total: 6 })}</small>
              <b className="block text-[15px] mt-0.5">{t(`setup.accel.pose.${pose}`)}</b>
              <p className="text-[11.5px] text-muted mt-1">{t("setup.accel.hold")}</p>
              <div className="flex items-center gap-2 mt-3">
                <button className="btn btn-primary" disabled={waiting} onClick={next}>
                  {waiting ? t("setup.accel.sampling") : t("setup.accel.next")}
                </button>
                <button className="btn btn-ghost" onClick={() => void cancelCalibration()}>
                  {t("common.cancel")}
                </button>
                <span className="text-[10.5px] text-dim flex items-center gap-1">
                  <span className="kbd">Enter</span>
                  <span className="kbd">Esc</span>
                </span>
                {poseMatches(pose, roll, pitch) && <span className="text-[11px] text-ok">✓ {t("setup.accel.looksRight")}</span>}
              </div>
            </>
          ) : accel.status === "starting" ? (
            <>
              <p className="text-sm text-muted">{t("setup.accel.starting")}</p>
              <button className="btn btn-ghost mt-3" onClick={() => void cancelCalibration()}>
                {t("common.cancel")}
              </button>
            </>
          ) : accel.status === "cancelling" ? (
            <p className="text-sm text-muted">{t("setup.cal.stopping")}</p>
          ) : accel.status === "cancelled" ? (
            <>
              <b className="text-[14px]">{t("setup.cal.stoppedTitle")}</b>
              <p className="text-[11.5px] text-muted mt-1">{t("setup.cal.nothingSaved")}</p>
            </>
          ) : accel.status === "done" ? (
            <>
              <b className="text-ok text-[14px]">✓ {t("setup.accel.done")}</b>
              <p className="text-[11.5px] text-muted mt-1">{t("setup.accel.doneHelp")}</p>
            </>
          ) : accel.status === "failed" ? (
            <>
              <b className="text-bad text-[14px]">{t("setup.accel.failed")}</b>
              <p className="text-[11.5px] text-muted mt-1">{t("setup.accel.failedHelp")}</p>
            </>
          ) : (
            <p className="text-[11.5px] text-muted">
              {offs === undefined ? "" : offs === 0 ? t("setup.accel.neverCalibrated") : t("setup.accel.calibratedBefore")}
            </p>
          )}
          {!running && (
            <button className="btn btn-primary mt-3" disabled={armed} onClick={start}>
              {accel.status === "idle" ? t("setup.accel.start") : t("setup.accel.again")}
            </button>
          )}
          {armed && <p className="text-[11px] text-warn mt-2">{t("setup.disarmFirst")}</p>}
        </div>
      </div>
      <ol className="mx-3 mt-2 grid grid-cols-6 gap-1">
        {ACCEL_POSES.map((p, i) => {
          const n = i + 1;
          const done = accel.status === "done" || (accel.status === "running" && n < accel.pos);
          const now = accel.status === "running" && n === accel.pos;
          return (
            <li
              key={p}
              className={`rounded-md border px-1 pt-1 pb-1.5 flex flex-col items-center ${now ? "border-primary bg-primary-soft" : "border-line"}`}
            >
              <Pose3D pose={p} size={44} />
              <span className={`text-[10px] text-center leading-tight ${done ? "text-ok" : now ? "text-fg" : "text-dim"}`}>
                {done ? "✓ " : ""}
                {t(`setup.accel.short.${p}`)}
              </span>
            </li>
          );
        })}
      </ol>

      <SectionTitle>{t("setup.accel.quick")}</SectionTitle>
      <div className="px-3 grid grid-cols-2 gap-2">
        <QuickCal
          title={t("setup.accel.level")}
          help={t("setup.accel.levelHelp")}
          busy={busy === "level"}
          disabled={armed || running || !!busy}
          onClick={() => once("level", () => core.accelCalStart("level"), "setup.accel.levelDone")}
        />
        <QuickCal
          title={t("setup.accel.simple")}
          help={t("setup.accel.simpleHelp")}
          busy={busy === "simple"}
          disabled={armed || running || !!busy}
          onClick={() => once("simple", () => core.accelCalStart("simple"), "setup.accel.done")}
        />
        <QuickCal
          title={t("setup.accel.gyro")}
          help={t("setup.accel.gyroHelp")}
          busy={busy === "gyro"}
          disabled={armed || running || !!busy}
          onClick={() => once("gyro", () => core.gyroCal(), "setup.accel.gyroDone")}
        />
        <QuickCal
          title={t("setup.accel.baro")}
          help={t("setup.accel.baroHelp")}
          busy={busy === "baro"}
          disabled={armed || running || !!busy}
          onClick={() => once("baro", () => core.baroCal(), "setup.accel.baroDone")}
        />
      </div>
    </div>
  );
}

function QuickCal({ title, help, onClick, disabled, busy }: { title: string; help: string; onClick: () => void; disabled: boolean; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="rounded-md border border-line p-2 flex flex-col gap-1">
      <b className="text-[12px]">{title}</b>
      <span className="text-[10.5px] text-dim leading-snug flex-1">{help}</span>
      <button className="btn self-start mt-1" disabled={disabled} onClick={onClick}>
        {busy ? t("setup.working") : t("setup.calibrate")}
      </button>
    </div>
  );
}
