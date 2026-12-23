// Resume mission card on the Fly view. Shows when the active vehicle left its
// mission part way:
//   - in the air (RTL, Loiter...): continue the mission at an item;
//   - on the ground (after an RTL, a landing or a battery swap): rebuild the
//     mission from the last waypoint reached (the core keeps the takeoff and
//     the speed/camera settings, skips what was flown), then start it;
//   - landed at the end of the mission: offer to remove it from the vehicle.
import { ChevronLeft, ChevronRight, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { run } from "../lib/actions";
import { core, type MissionItem } from "../lib/core";
import { current, defaultFrom, finished, remaining, skippedBefore, stepFrom, useResume, type ResumeRecord } from "../lib/missionResume";
import { leaveLibraryMission } from "../lib/missionLibrary";
import { ORDER, VERTICAL, anchorCss, useFloating } from "../lib/placement";
import { guard } from "../lib/safety";
import { useApp } from "../lib/store";
import { useLogs } from "../lib/logs";

type Phase = "continue" | "resume" | "ready" | "done" | null;

/** What the card offers now. */
export function phaseOf(rec: ResumeRecord | null, armed: boolean, items: MissionItem[] | null): Phase {
  if (!rec || rec.active) return null;
  if (rec.readyAt !== null) return "ready";
  if (rec.stoppedAt === null) return null;
  // Flown to its end: nothing to continue in the air; on the ground, offer to remove it
  // once the vehicle's mission is read and still the one flown. No mission on the
  // vehicle (only home, e.g. another vehicle now on this id): nothing to remove.
  if (rec.done) return armed || !items || items.length < 2 ? null : "done";
  // Armed and out of the mission mode: in the air (or about to be).
  if (armed) return rec.stoppedBy ? "continue" : null;
  if (!items) return null;
  // No mission on the vehicle (only home): nothing to resume, and nothing to remove.
  if (items.length < 2) return null;
  return finished(items, rec.stoppedAt) ? "done" : "resume";
}

function Stepper({ label, value, onStep }: { label: string; value: number; onStep: (d: -1 | 1) => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-dim flex-1">{label}</span>
      <button className="btn btn-ghost w-5 h-5 p-0" data-resume-prev onClick={() => onStep(-1)}>
        <ChevronLeft size={12} />
      </button>
      <b className="num text-fg w-12 text-center">{t("resume.wp", { n: value })}</b>
      <button className="btn btn-ghost w-5 h-5 p-0" data-resume-next onClick={() => onStep(1)}>
        <ChevronRight size={12} />
      </button>
    </div>
  );
}

export function ResumeCard() {
  const { t } = useTranslation();
  const tel = useApp((s) => s.t);
  const seen = useApp((s) => s.vehicleSeen);
  const missionMode = useApp((s) => s.profile?.commands.mission ?? null);
  const replay = useLogs((s) => !!s.replay);
  const records = useResume((s) => s.records);
  const setRecords = useResume((s) => s.set);
  const sysid = tel?.sysid ?? 0;
  const armed = tel?.armed ?? false;
  const rec = current(records[String(sysid)], Date.now());
  const [items, setItems] = useState<MissionItem[] | null>(null);
  const [from, setFrom] = useState<number | null>(null);
  // The item to continue at in the air; null: where it stopped.
  const [pick, setPick] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  // On the ground, the vehicle's mission, read again whenever where it
  // stopped changes. Not in the air: a download holds the link's transaction
  // lock and would delay a Land or Return pressed meanwhile.
  const stoppedAt = rec?.stoppedAt ?? null;
  const readyAt = rec?.readyAt ?? null;
  const key = String(sysid);
  useEffect(() => {
    setItems(null);
    setPick(null);
    if ((stoppedAt === null && readyAt === null) || armed || !seen || replay) return;
    let live = true;
    void (async () => {
      try {
        const m = await core.missionDownload();
        const fp = await core.missionFingerprint(m);
        if (!live) return;
        const store = useResume.getState();
        const r = store.records[key];
        if (!r) return;
        if (stoppedAt === null) {
          // "Ready": only while the vehicle still holds the rebuilt mission. A
          // new plan, or another vehicle on this id (a new simulator), ends it.
          if (r.readyAt !== null && r.fp !== fp) store.set({ records: { ...store.records, [key]: { ...r, readyAt: null, at: Date.now() } } });
          return;
        }
        if (r.stoppedAt !== stoppedAt) return;
        if (r.fp !== null && r.fp !== fp) {
          // Not the mission it stopped with any more (a new plan, or another
          // vehicle on this id): the offer goes.
          store.set({ records: { ...store.records, [key]: { ...r, stoppedAt: null, readyAt: null, at: Date.now() } } });
          return;
        }
        if (r.fp === null) store.set({ records: { ...store.records, [key]: { ...r, fp } } });
        setItems(m);
        setFrom(defaultFrom(m, stoppedAt));
      } catch {
        /* no mission read: nothing offered */
      }
    })();
    return () => {
      live = false;
    };
  }, [key, stoppedAt, readyAt, armed, seen, replay]);

  const phase = seen && !replay && missionMode ? phaseOf(rec, armed, items) : null;
  const anchor = { right: 60, top: 140 };
  const spot = useFloating("resumeCard", box, { anchor, order: ORDER.resumeCard, bias: VERTICAL, off: !phase });
  if (!phase || !rec) return null;

  const update = (p: Partial<ResumeRecord>) => setRecords({ records: { ...records, [String(sysid)]: { ...rec, ...p, at: Date.now() } } });
  const dismiss = () => update({ stoppedAt: null, readyAt: null });
  const total = items ? items.length - 1 : 0;
  const at = pick ?? rec.stoppedAt ?? 1;
  const busyRun = async <T,>(p: () => Promise<T | undefined>) => {
    setBusy(true);
    try {
      return await p();
    } finally {
      setBusy(false);
    }
  };

  const rebuild = (n: number) =>
    busyRun(async () => {
      // The core refuses when the vehicle no longer has the mission this offer is for.
      const r = await run(core.missionResume(n, rec.fp), "resume.rebuilt", { n });
      if (r) {
        leaveLibraryMission();
        useApp.getState().set({ mission: r.items, missionDirty: false, selectedWp: null });
        update({ stoppedAt: null, readyAt: r.resume_at, fp: r.fingerprint });
      }
      return r;
    });
  const remove = () =>
    busyRun(async () => {
      const ok = await run(core.missionClear("mission", sysid), "resume.removed");
      if (ok !== undefined) {
        leaveLibraryMission();
        useApp.getState().set({ mission: [], missionDirty: false, selectedWp: null });
        dismiss();
      }
      return ok;
    });

  const why = rec.stoppedBy ? t("resume.by", { mode: rec.stoppedBy }) : t("resume.byDisarm");
  const left = items && rec.stoppedAt !== null ? remaining(items, rec.stoppedAt) : 0;

  return (
    <div
      ref={box}
      data-resume-card={phase}
      style={spot ? { left: spot.x, top: spot.y } : anchorCss(anchor)}
      className="absolute z-600 panel w-[268px] text-[11.5px] select-none"
    >
      <div className="flex items-center gap-1.5 h-7 px-2 border-b border-line/60">
        <RotateCcw size={12} className="text-primary" />
        <b className="text-fg whitespace-nowrap">{t(phase === "done" ? "resume.doneTitle" : "resume.title")}</b>
        <span className="flex-1" />
        <button className="btn btn-ghost w-5 h-5 p-0" data-resume-dismiss title={t("resume.dismiss")} onClick={dismiss}>
          <X size={12} />
        </button>
      </div>
      <div className="p-2 flex flex-col gap-2">
        {phase === "continue" && (
          <>
            <div className="text-muted">{t("resume.leftAt", { n: rec.stoppedAt, why })}</div>
            <Stepper label={t("resume.continueAt")} value={at} onStep={(d) => setPick(Math.max(1, at + d))} />
            <button
              className="btn btn-primary"
              data-resume-continue
              disabled={busy}
              onClick={() => void guard({ kind: "mission" }, () => busyRun(() => run(core.missionContinueAt(at), "resume.continued", { n: at })))}
            >
              {t("resume.continue", { n: at })}
            </button>
          </>
        )}
        {phase === "resume" && items && rec.stoppedAt !== null && (
          <>
            <div className="text-muted">{t("resume.stoppedAt", { n: rec.stoppedAt, total, why })}</div>
            {from === null ? (
              <div className="text-dim">{t("resume.nothingFlown")}</div>
            ) : (
              <>
                <Stepper label={t("resume.from")} value={from} onStep={(d) => setFrom(stepFrom(items, from, d))} />
                <div className="text-dim">{t("resume.plan", { skipped: skippedBefore(items, from), left })}</div>
                <button className="btn btn-primary" data-resume-rebuild disabled={busy} onClick={() => void rebuild(from)}>
                  {t("resume.rebuild", { n: from })}
                </button>
              </>
            )}
            <button className="btn btn-ghost text-dim" data-resume-remove disabled={busy} onClick={() => void remove()}>
              {t("resume.remove")}
            </button>
          </>
        )}
        {phase === "ready" && rec.readyAt !== null && (
          <>
            <div className="text-muted">{t("resume.ready", { n: rec.readyAt })}</div>
            {!armed && <div className="text-dim">{t("resume.armFirst")}</div>}
            <button
              className="btn btn-primary"
              data-resume-start
              disabled={busy || !armed}
              onClick={() => void guard({ kind: "mission" }, () => busyRun(async () => (await run(core.missionStartNow().then(() => true), "actions.missionStarted")) && update({ readyAt: null })))}
            >
              {t("actions.startMission")}
            </button>
          </>
        )}
        {phase === "done" && (
          <>
            <div className="text-muted">{t("resume.done")}</div>
            <div className="grid grid-cols-2 gap-1.5">
              <button className="btn" data-resume-keep onClick={dismiss}>
                {t("resume.keep")}
              </button>
              <button className="btn btn-primary" data-resume-remove disabled={busy} onClick={() => void remove()}>
                {t("resume.removeShort")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
