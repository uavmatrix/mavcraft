// "Send to fleet" on the Plan map: the plan in this view goes to several
// vehicles, each its own copy (side by side, stepped in height, or its own
// share of the survey lanes), with a start gap between them. The card shows
// each vehicle's route length, time and checks and how close the routes come;
// the routes are drawn on the map in the vehicles' colours (fleetMissionLayer.ts).
// Upload writes every mission at once; Start (slide) takes them off one after
// another; Stop all holds everyone.
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, CheckCircle2, CircleDashed, Loader2, Octagon, Upload, Users, X, XCircle } from "lucide-react";
import { useApp } from "../lib/store";
import { useFleet, vehicleColor, vehicleName, type RowState } from "../lib/fleet";
import { fmtDist, useUnits } from "../lib/units";
import { fmtDuration } from "../lib/mission";
import { closeFleetMission, offerStart, openFleetMission, planKey, recompute, partlyUploaded, sendable, startAll, startable, stopFleetMission, uploadAll, useFleetMission, useSyncPrefs } from "../lib/fleetMission";
import { cancelSurvey } from "../lib/surveyState";
import { cancelLanding } from "../lib/landingState";
import { cancelDelivery } from "../lib/deliveryState";
import { useLibrary } from "../lib/missionLibrary";
import type { Spread, SyncPattern } from "../lib/missionSync";
import { Field } from "./SurveyPanel";
import { HelpTip } from "./HelpTip";
import { SlideToConfirm } from "./SlideToConfirm";
import { useMsg } from "./FleetDialogs";
import { isolate } from "../lib/bidi";
import { useSecondPress } from "../lib/useSecondPress";

/** The "To fleet" toolbar button. Needs two or more vehicles and a plan. */
/** Open or close "Send to fleet": what the toolbar button and the More menu use. */
export function useFleetMissionAction() {
  const { t } = useTranslation();
  const count = useFleet((f) => f.vehicles.length);
  const items = useApp((s) => s.mission.length);
  const open = useFleetMission((s) => s.open);
  const ok = count >= 2 && items >= 2;
  const toggle = () => {
    if (open) return closeFleetMission();
    // One tool on the map at a time.
    cancelSurvey();
    cancelLanding();
    cancelDelivery();
    useLibrary.getState().set({ open: false });
    openFleetMission();
  };
  const title = count < 2 ? t("fleetMission.needTwo") : items < 2 ? t("plan.empty") : t("fleetMission.buttonTitle");
  return { open, disabled: !ok && !open, title, toggle };
}

export function FleetMissionButton() {
  const { t } = useTranslation();
  const { open, disabled, title, toggle } = useFleetMissionAction();
  return (
    <button className={`btn btn-ghost h-6 px-1.5 whitespace-nowrap shrink-0 ${open ? "text-primary" : ""}`} disabled={disabled} title={title} onClick={toggle}>
      <Users size={13} /> {t("fleetMission.button")}
    </button>
  );
}

const ICON: Record<RowState, React.ReactNode> = {
  pending: <CircleDashed size={12} className="text-dim" />,
  sending: <Loader2 size={12} className="animate-spin text-primary" />,
  waiting: <Loader2 size={12} className="animate-spin text-primary" />,
  done: <CheckCircle2 size={12} className="text-ok" />,
  skipped: <CircleDashed size={12} className="text-muted" />,
  failed: <XCircle size={12} className="text-bad" />,
};

export function FleetMissionPanel() {
  const { t } = useTranslation();
  const tm = useMsg();
  useUnits((u) => `${u.dist}${u.alt}${u.speed}`);
  const open = useFleetMission((s) => s.open);
  const targets = useFleetMission((s) => s.targets);
  const plan = useFleetMission((s) => s.plan);
  const uploadJobId = useFleetMission((s) => s.uploadJob);
  const startJobId = useFleetMission((s) => s.startJob);
  const sent = useFleetMission((s) => s.sent);
  const vehicles = useFleet((f) => f.vehicles);
  const uploadJob = useFleet((f) => (uploadJobId !== null ? f.jobs[uploadJobId] : undefined));
  const startJob = useFleet((f) => (startJobId !== null ? f.jobs[startJobId] : undefined));
  const o = useSyncPrefs();
  const sure = useSecondPress();
  useEffect(sure.drop, [plan, sure.drop]);

  if (!open) return null;
  const toggle = (s: number) => {
    const next = targets.includes(s) ? targets.filter((x) => x !== s) : [...targets, s];
    useFleetMission.getState().set({ targets: next });
    recompute(true);
  };
  const rows = plan?.rows ?? [];
  const send = sendable(plan);
  const closest = plan?.closest[0];
  const warnCount = rows.reduce((n, r) => n + r.check.warnings.length, 0);
  const risky = !!plan?.tooClose || warnCount > 0;
  const changed = sent !== null && sent !== planKey(plan);
  const ready = startable();
  const partial = partlyUploaded();
  const uploading = uploadJob && Object.values(uploadJob.rows).some((r) => r.state === "pending" || r.state === "sending" || r.state === "waiting");
  const starting = startJob && Object.values(startJob.rows).some((r) => r.state === "pending" || r.state === "sending" || r.state === "waiting");
  const anyArmed = vehicles.some((v) => targets.includes(v.sysid) && v.armed);
  const pattern = (p: SyncPattern) => o.set({ pattern: p });

  const upload = () => {
    if (risky && !sure.press()) return;
    sure.drop();
    void uploadAll();
  };

  return (
    <div
      className="absolute end-3 top-3 z-600 w-[310px] max-h-[calc(100%-24px)] overflow-y-auto rounded-lg border border-line bg-panel/95 backdrop-blur shadow-2xl text-xs"
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-1.5 px-2 h-8 border-b border-line sticky top-0 bg-panel z-10">
        <Users size={13} className="text-primary" />
        <b className="font-semibold">{t("fleetMission.title")}</b>
        <HelpTip text={t("fleetMission.help")} />
        <span className="flex-1" />
        <button className="text-dim hover:text-fg" onClick={closeFleetMission} title={t("common.close")}>
          <X size={14} />
        </button>
      </div>

      <div className="p-2 space-y-2.5">
        {/* vehicles */}
        <div>
          <div className="text-dim mb-1">{t("fleetMission.vehicles")}</div>
          <div className="flex flex-wrap gap-1">
            {vehicles.map((v) => {
              const on = targets.includes(v.sysid);
              return (
                <button
                  key={v.sysid}
                  className={`h-6 px-1.5 rounded border flex items-center gap-1 ${on ? "border-primary/60 bg-primary/10 text-fg" : "border-line text-muted"}`}
                  onClick={() => toggle(v.sysid)}
                  title={on ? t("fleetMission.leaveOut") : t("fleetMission.include")}
                >
                  <span className="w-2 h-2 rounded-full" style={{ background: vehicleColor(v.sysid), opacity: on ? 1 : 0.4 }} />
                  {vehicleName(v.sysid)}
                </button>
              );
            })}
          </div>
        </div>

        {/* pattern */}
        <div className="grid grid-cols-2 gap-1">
          {(["offset", "split"] as SyncPattern[]).map((p) => (
            <button key={p} className={`btn h-7 px-2 ${o.pattern === p ? "btn-primary" : ""}`} onClick={() => pattern(p)} title={t(`fleetMission.patternHelp.${p}`)}>
              {t(`fleetMission.pattern.${p}`)}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-x-2 gap-y-1">
          {o.pattern === "offset" && (
            <>
              <Field label={t("fleetMission.side")} dim="dist" digits={0} value={o.side} onCommit={(x) => x >= 0 && x <= 1000 && o.set({ side: x })} />
              <label className="flex flex-col gap-0.5 min-w-0">
                <span className="text-dim truncate">{t("fleetMission.spread")}</span>
                <select className="input h-6 px-1 text-xs" value={o.spread} onChange={(e) => o.set({ spread: e.target.value as Spread })}>
                  {(["centre", "right", "left"] as Spread[]).map((s) => (
                    <option key={s} value={s}>
                      {t(`fleetMission.spreadOpt.${s}`)}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          <Field label={t("fleetMission.altStep")} dim="alt" digits={0} value={o.altStep} onCommit={(x) => x >= 0 && x <= 100 && o.set({ altStep: x })} />
          <Field label={t("fleetMission.gap")} unit="s" digits={0} value={o.gap} onCommit={(x) => x >= 0 && x <= 120 && o.set({ gap: x })} />
          <Field label={t("fleetMission.minSep")} dim="dist" digits={0} value={o.minSep} onCommit={(x) => x >= 1 && x <= 500 && o.set({ minSep: x })} />
        </div>

        {/* per vehicle */}
        {rows.length > 0 && (
          <div className="rounded-md bg-bg/60 border border-line divide-y divide-line/60">
            {rows.map((r) => {
              const up = uploadJob?.rows[r.sysid];
              const go = startJob?.rows[r.sysid];
              const live = go ?? up;
              return (
                <div key={r.sysid} className="px-2 py-1.5">
                  <div className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: vehicleColor(r.sysid) }} />
                    <b className="font-semibold truncate flex-1">{vehicleName(r.sysid)}</b>
                    <span className="num text-muted" title={r.endless ? t("missionStats.endless") : undefined}>
                      {fmtDist(r.dist)}
                      {r.endless && "+"} · {fmtDuration(r.time)}
                      {r.endless && "+"}
                      {r.delay > 0 && ` · ${isolate(`+${Math.round(r.delay)} s`)}`}
                    </span>
                  </div>
                  {live && (
                    <div className={`flex items-center gap-1 mt-0.5 ${live.state === "failed" ? "text-bad" : live.state === "done" ? "text-ok" : "text-muted"}`}>
                      {ICON[live.state]} {tm(live.text)}
                    </div>
                  )}
                  {r.check.blocks.map((m, i) => (
                    <div key={`b${i}`} className="text-bad leading-snug mt-0.5">
                      {tm(m)}
                    </div>
                  ))}
                  {r.check.warnings.map((m, i) => (
                    <div key={`w${i}`} className="text-warn leading-snug mt-0.5">
                      {tm(m)}
                    </div>
                  ))}
                </div>
              );
            })}
            {plan?.left.map((l) => (
              <div key={l.sysid} className="px-2 py-1.5 flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: vehicleColor(l.sysid) }} />
                <b className="font-semibold truncate">{vehicleName(l.sysid)}</b>
                <span className="text-bad">{tm(l.blocks[0])}</span>
              </div>
            ))}
          </div>
        )}
        {rows.length === 0 && <p className="text-dim">{t("fleetMission.pickVehicles")}</p>}

        {/* separation */}
        {closest && (
          <div className={`flex items-start gap-1.5 rounded-md px-2 py-1.5 border ${plan?.tooClose ? "border-bad/50 bg-bad/10 text-bad" : "border-ok/40 bg-ok/5 text-ok"}`}>
            {plan?.tooClose ? <AlertTriangle size={13} className="mt-px shrink-0" /> : <CheckCircle2 size={13} className="mt-px shrink-0" />}
            <span className="leading-snug">
              {t(plan?.onReturn ? "fleetMission.tooCloseReturn" : plan?.tooClose ? "fleetMission.tooClose" : "fleetMission.closest", {
                dist: fmtDist(closest.dist),
                a: vehicleName(closest.a),
                b: vehicleName(closest.b),
                time: fmtDuration(closest.t),
                min: fmtDist(o.minSep),
              })}
            </span>
          </div>
        )}
        {o.pattern === "offset" && o.side < o.minSep && rows.length > 1 && <p className="text-dim leading-snug">{t("fleetMission.trailHint")}</p>}

        {/* send */}
        <button className={`btn h-7 px-3 w-full ${sure.asking !== null ? "btn-danger" : "btn-primary"}`} disabled={!send.length || !!uploading || anyArmed} onClick={upload} title={anyArmed ? t("fleetMission.armedHint") : undefined}>
          <Upload size={13} /> {sure.asking !== null ? t("fleetMission.uploadAnyway", { count: send.length }) : t("fleetMission.upload", { count: send.length })}
        </button>
        {anyArmed && <p className="text-dim leading-snug">{t("fleetMission.armedHint")}</p>}
        {changed && <p className="text-warn leading-snug">{t("fleetMission.changed")}</p>}

        {partial && !changed && <p className="text-warn leading-snug">{t("fleetMission.partial")}</p>}
        {/* Once they fly, starting again would take off and restart every mission: Stop all is the control then. */}
        {offerStart(ready.length, changed, !!starting, anyArmed, !!startJob && Object.values(startJob.rows).some((r) => r.state === "done")) && (
          <SlideToConfirm
            label={t("fleetMission.slideStart", { count: ready.length })}
            releaseLabel={t("fleetMission.releaseStart")}
            busy={!!starting}
            disabled={!!starting}
            onConfirm={() => void startAll()}
          />
        )}
        {(startJob || anyArmed) && (
          <button className="btn btn-danger h-7 px-3 w-full" onClick={() => void stopFleetMission()} title={t("fleet.action.holdHelp")}>
            <Octagon size={13} /> {t("fleetMission.stopAll")}
          </button>
        )}
        <p className="text-dim leading-snug">{t(o.pattern === "split" ? "fleetMission.splitNote" : "fleetMission.offsetNote")} {t("fleetMission.speedNote")}</p>
      </div>
    </div>
  );
}
