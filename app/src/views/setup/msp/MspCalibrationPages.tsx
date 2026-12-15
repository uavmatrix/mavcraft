// Setup › Accelerometer and Setup › Compass for INAV and Betaflight boards.
// INAV takes six still readings, one per side, and works out which side is
// down itself; Betaflight takes one, level. The compass calibration runs on
// the board for a fixed time while the aircraft is turned around.
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core, type MspCalibration } from "../../../lib/core";
import { errorText } from "../../../lib/actions";
import { poseMatches, type AccelPose } from "../../../lib/calibration";
import { INAV_POSES, nextPose, sameTriplet } from "../../../lib/mspCalibration";
import { useVehicle } from "../../../lib/store";
import { burstOnVehicle } from "../../../lib/setupVehicle";
import { SectionTitle } from "../../../components/ParamControls";
import { Lead } from "../common";
import { Pose3D } from "../AccelPage";

type Msg = { ok: boolean; text: string } | null;

function useCalibration() {
  const [cal, setCal] = useState<MspCalibration | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const c = await core.mspCalibration();
      setCal(c);
      setErr(null);
      return c;
    } catch (e) {
      setErr(errorText(e));
      return null;
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  // While the board calibrates (its own start-up gyro calibration, or a run
  // started before the page opened), read again until it's done, so the
  // buttons come back.
  const busy = cal?.busy ?? false;
  useEffect(() => {
    if (!busy) return;
    const id = setInterval(() => void load(), 1000);
    return () => clearInterval(id);
  }, [busy, load]);
  return { cal, setCal, err, load };
}

function Triplet({ label, v }: { label: string; v: number[] | null }) {
  if (!v) return null;
  return (
    <div className="flex items-baseline gap-2 text-[11.5px]">
      <span className="text-muted w-28 shrink-0">{label}</span>
      <span className="num text-fg">{v.map((n, i) => `${"XYZ"[i]} ${n}`).join("   ")}</span>
    </div>
  );
}

function Loading({ err, retry }: { err: string | null; retry: () => void }) {
  const { t } = useTranslation();
  return (
    <div>
      <Lead>{err ?? t("setup.msp.cal.loading")}</Lead>
      {err && (
        <button className="btn h-7 px-3 mx-3" onClick={retry}>
          {t("setup.msp.retry")}
        </button>
      )}
    </div>
  );
}

export function MspAccelPage() {
  const { t } = useTranslation();
  const fw = useVehicle((v) => v.firmware, null);
  const armed = useVehicle((v) => v.armed, false);
  const roll = useVehicle((v) => v.roll, 0);
  const pitch = useVehicle((v) => v.pitch, 0);
  const { cal, setCal, err, load } = useCalibration();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const reading = useRef(false);

  if (!cal) return <Loading err={err} retry={() => void load()} />;
  if (!cal.acc) return <Lead>{t("setup.msp.cal.noAcc")}</Lead>;

  const inav = cal.positions !== null;
  const done = cal.positions ?? [];
  const pose: AccelPose = inav ? nextPose(done) : "level";
  const all = inav && done.every(Boolean);

  const read = async () => {
    // Taken before the first await, so a double click sends one reading.
    if (reading.current) return;
    reading.current = true;
    setBusy(true);
    if (!(await burstOnVehicle("accel", 60000))) {
      reading.current = false;
      setBusy(false);
      return;
    }
    setMsg(null);
    try {
      const c = await core.mspCalibrate("acc");
      setCal(c);
      setMsg({
        ok: true,
        text: !inav ? t("setup.msp.cal.levelDone") : c.positions?.every(Boolean) ? t("setup.msp.cal.allDone") : t("setup.msp.cal.taken"),
      });
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
      await load();
    } finally {
      reading.current = false;
      setBusy(false);
    }
  };

  return (
    <div>
      <Lead>{inav ? t("setup.msp.cal.inavLead") : t("setup.msp.cal.bfLead")}</Lead>
      {cal.acc_needed && <p className="px-3 pb-2 text-[11.5px] text-warn">{t("setup.msp.cal.accNeeded")}</p>}
      <div className="px-3 flex gap-4 items-start flex-wrap">
        <div className="flex flex-col items-center gap-1">
          <Pose3D pose={all ? "level" : pose} />
          {!all && (
            <span className={`text-[11px] ${poseMatches(pose, roll, pitch) ? "text-ok" : "text-dim"}`}>
              {poseMatches(pose, roll, pitch) ? t("setup.msp.cal.looksRight") : t("setup.msp.cal.notYet")}
            </span>
          )}
        </div>
        <div className="flex-1 min-w-[260px]">
          {inav ? (
            <>
              <SectionTitle>{t("setup.msp.cal.positions")}</SectionTitle>
              <ul className="grid grid-cols-2 gap-x-4 gap-y-1 py-1">
                {INAV_POSES.map((p, i) => (
                  <li key={p} className={`flex items-center gap-2 text-[12px] ${done[i] ? "text-fg" : p === pose && !all ? "text-primary" : "text-dim"}`}>
                    <span className={`w-4 h-4 rounded-full grid place-items-center text-[10px] ${done[i] ? "bg-ok/20 text-ok" : "bg-raised"}`}>{done[i] ? "✓" : i + 1}</span>
                    {t(`setup.msp.cal.pose.${p}`)}
                  </li>
                ))}
              </ul>
              <p className="text-[11px] text-muted pb-2">{all ? t("setup.msp.cal.againHint") : t("setup.msp.cal.placeHint", { pose: t(`setup.msp.cal.pose.${pose}`) })}</p>
            </>
          ) : (
            <p className="text-[11.5px] text-muted pb-2">{t("setup.msp.cal.bfHint")}</p>
          )}
          <button className="btn btn-primary h-7 px-3" disabled={busy || armed || cal.busy} onClick={() => void read()}>
            {busy ? t("setup.msp.cal.reading") : inav ? t("setup.msp.cal.takeReading") : t("setup.msp.cal.calibrateLevel")}
          </button>
          {armed && <p className="text-[11px] text-warn pt-1">{t("setup.msp.cal.disarm")}</p>}
          {msg && <p className={`pt-2 text-[11.5px] ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</p>}
          <SectionTitle>{t("setup.msp.cal.results")}</SectionTitle>
          <Triplet label={t("setup.msp.cal.offsets")} v={cal.acc_zero} />
          <Triplet label={t("setup.msp.cal.gains")} v={cal.acc_gain} />
          {fw === "inav" && !all && done.some(Boolean) && <p className="text-[11px] text-dim pt-1">{t("setup.msp.cal.partial")}</p>}
        </div>
      </div>
    </div>
  );
}

export function MspCompassPage() {
  const { t } = useTranslation();
  const fw = useVehicle((v) => v.firmware, null);
  const armed = useVehicle((v) => v.armed, false);
  const { cal, setCal, err, load } = useCalibration();
  const [left, setLeft] = useState<number | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  // Set before the first await, so a second click can't start a second run.
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const before = useRef<number[] | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const bf = fw === "betaflight";

  useEffect(() => () => clearInterval(timer.current), []);

  const finish = useCallback(async () => {
    if (timer.current === undefined) return;
    clearInterval(timer.current);
    timer.current = undefined;
    setLeft(null);
    const c = await load();
    if (!c) return;
    setMsg(
      sameTriplet(before.current, c.mag_zero)
        ? { ok: false, text: bf ? t("setup.msp.cal.magSameBf") : t("setup.msp.cal.magSame") }
        : { ok: true, text: t("setup.msp.cal.magDone") },
    );
  }, [bf, load, t]);

  if (!cal) return <Loading err={err} retry={() => void load()} />;
  if (!cal.mag) return <Lead>{t("setup.msp.cal.noMag")}</Lead>;

  const start = async () => {
    if (startingRef.current || timer.current !== undefined) return;
    startingRef.current = true;
    setStarting(true);
    try {
      await begin();
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };
  const begin = async () => {
    // INAV collects for mag_calibration_time; Betaflight waits up to 15 s
    // for the turning to start, then collects for 30 s.
    const total = cal.mag_seconds + (bf ? 15 : 0);
    if (!(await burstOnVehicle("compass", (total + 20) * 1000))) return;
    setMsg(null);
    before.current = cal.mag_zero;
    try {
      setCal(await core.mspCalibrate("mag"));
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
      return;
    }
    const end = Date.now() + (total + 2) * 1000;
    setLeft(total);
    timer.current = setInterval(() => {
      const s = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      setLeft(s);
      if (bf) {
        // Betaflight flags the run while it lasts; it ends early when the
        // aircraft wasn't turned within 15 s.
        void core
          .mspCalibration()
          .then((c) => {
            setCal(c);
            if (!c.busy && Date.now() > end - total * 1000 + 3000) void finish();
          })
          .catch(() => {});
      }
      if (s === 0) void finish();
    }, 1000);
  };

  const running = left !== null;
  return (
    <div>
      <Lead>{bf ? t("setup.msp.cal.magLeadBf", { s: cal.mag_seconds }) : t("setup.msp.cal.magLead", { s: cal.mag_seconds })}</Lead>
      {cal.mag_needed && <p className="px-3 pb-2 text-[11.5px] text-warn">{t("setup.msp.cal.magNeeded")}</p>}
      <div className="px-3">
        <button className="btn btn-primary h-7 px-3" disabled={running || starting || armed || cal.busy} onClick={() => void start()}>
          {running ? t("setup.msp.cal.magRunning", { s: left }) : t("setup.msp.cal.magStart")}
        </button>
        {armed && <p className="text-[11px] text-warn pt-1">{t("setup.msp.cal.disarm")}</p>}
        {running && <p className="pt-2 text-[11.5px] text-primary">{bf ? t("setup.msp.cal.turnBf") : t("setup.msp.cal.turn")}</p>}
        {msg && <p className={`pt-2 text-[11.5px] ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</p>}
        <SectionTitle>{t("setup.msp.cal.results")}</SectionTitle>
        <Triplet label={t("setup.msp.cal.offsets")} v={cal.mag_zero} />
        <Triplet label={t("setup.msp.cal.gains")} v={cal.mag_gain} />
      </div>
    </div>
  );
}
