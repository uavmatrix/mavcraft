// The landing pattern card on the Plan map: fixed-wing or VTOL, the approach
// altitude, final length, glide slope, course and loiter, with live checks.
// The pattern is moved on the map (landingLayer.ts); Insert puts its items at
// the end of the mission, and the card stays open so it can be tweaked and
// updated in place.
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDownToDot, Plane, PlaneLanding, RotateCcw, RotateCw, X } from "lucide-react";
import { useApp } from "../lib/store";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { paramValue } from "../lib/paramNames";
import { fmtDist, useUnits } from "../lib/units";
import { framesFor, planVehicleId, PLAN_VEHICLES } from "../lib/survey";
import { cancelDraw, useDraw } from "../lib/mapDraw";
import { drawPlace } from "../lib/planDraw";
import { currentVehicle, useSurveyPrefs } from "../lib/surveyState";
import { cameraStops, finalForSlope, findLanding, landingGeometry, landingKindsFor, landingWarnings, maxLandingSlope, type LandingKind, type LandingPattern } from "../lib/landing";
import { cancelLanding, changeLandingKind, commitLanding, landingInsertion, startLanding, useLanding, useLandingPrefs } from "../lib/landingState";
import { Check, Field, Line, NumBox, Stat } from "./SurveyPanel";
import { isolate } from "../lib/bidi";

const KIND_ICON = { fixedwing: Plane, vtol: ArrowDownToDot } as const;

function useVehicle() {
  const vehicleSeen = useApp((s) => s.vehicleSeen);
  const profile = useApp((s) => s.profile);
  const planFor = useSurveyPrefs((s) => s.planFor);
  return useMemo(() => currentVehicle(), [vehicleSeen, profile, planFor]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** The "+ Landing" toolbar button. */
/** Start (or close) a landing pattern: what the Add menu and any button use. */
export function useLandingAction() {
  const { v, connected } = useVehicle();
  const drawing = useDraw((d) => d.job?.tool === "landing");
  const open = useLanding((s) => s.pattern !== null) || drawing;
  // Offline, any plan can get a landing: the pick switches to a plane.
  const ok = !connected || landingKindsFor(v).length > 0;
  const start = () => {
    let veh = v;
    if (!connected && !landingKindsFor(v).length) {
      useSurveyPrefs.getState().set({ planFor: "ap-plane" });
      veh = currentVehicle().v;
    }
    // The mission's own landing opens as it is; a new one goes where the map is clicked.
    const own = findLanding(useApp.getState().mission);
    if (own) startLanding(veh, own.pattern.land);
    else drawPlace("landing", (at) => startLanding(veh, at));
  };
  const stop = () => {
    cancelDraw();
    cancelLanding();
  };
  return { ok, open, toggle: open ? stop : start };
}

export function LandingButton() {
  const { t } = useTranslation();
  const { ok, open, toggle } = useLandingAction();
  return (
    <button className={`btn btn-ghost h-6 px-1.5 ${open ? "text-primary" : ""}`} disabled={!ok} onClick={toggle} title={ok ? t("landing.buttonTitle") : t("landing.planesOnly")}>
      <PlaneLanding size={13} />
      {t("landing.button")}
    </button>
  );
}

/** The landing card, shown while a landing pattern is being edited. */
export function LandingPanel() {
  const { t } = useTranslation();
  const p = useLanding((s) => s.pattern);
  const block = useLanding((s) => s.block);
  const prefs = useLandingPrefs();
  const planFor = useSurveyPrefs((s) => s.planFor);
  const mission = useApp((a) => a.mission);
  const params = useApp((a) => a.params);
  const firmware = useApp((a) => a.profile?.kind.firmware ?? null);
  useUnits((u) => `${u.dist}${u.alt}${u.speed}`);
  const { v, connected } = useVehicle();
  const [justSet, setJustSet] = useState(false);

  if (!p) return null;
  const kinds = landingKindsFor(v);
  const g = landingGeometry(p);
  const set = (q: Partial<LandingPattern>) => useLanding.getState().set({ pattern: { ...p, ...q } });
  const frames = v ? framesFor(v) : [3];
  const ins = landingInsertion(mission, block);
  const updating = block !== null && ins.remove > 0 && !ins.replacesReturn;
  const maxSlope = maxLandingSlope(v, params);
  const warnings = landingWarnings(p, maxSlope);
  const fw = p.kind === "fixedwing";
  const px4 = v?.firmware === "px4";
  const hasCamera = cameraStops(mission.slice(0, ins.at)).length > 0;

  // Return can fly this landing: ArduPilot with RTL_AUTOLAND, PX4 with RTL_TYPE.
  const rtlParam = connected ? (px4 ? "RTL_TYPE" : "RTL_AUTOLAND") : null;
  const rtlValue = rtlParam ? paramValue(params, rtlParam, firmware) : undefined;
  const rtlOff = rtlValue === 0;

  const insert = () => {
    const r = commitLanding();
    if (!r.ok) return;
    const key = updating ? "landing.updated" : r.replacesReturn ? "landing.insertedReplacing" : "landing.inserted";
    useApp.getState().toast("ok", t(key, { count: r.count }));
  };

  return (
    <div
      className="absolute end-3 top-3 z-600 w-[290px] max-h-[calc(100%-24px)] overflow-y-auto rounded-xl border border-line bg-panel/95 backdrop-blur shadow-2xl text-xs"
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-1 px-2 h-8 border-b border-line sticky top-0 bg-panel z-10">
        <PlaneLanding size={13} className="text-primary me-0.5" />
        {(["fixedwing", "vtol"] as LandingKind[]).map((k) => {
          const Icon = KIND_ICON[k];
          const ok = kinds.includes(k);
          return (
            <button
              key={k}
              disabled={!ok}
              title={ok ? t(`landing.kindHelp.${k}`) : t(v?.vtol === null ? "landing.vtolUnknown" : "landing.needsVtol")}
              className={`h-6 px-1.5 rounded flex items-center gap-1 ${p.kind === k ? "bg-primary/20 text-primary" : "text-muted hover:text-fg"} disabled:opacity-35`}
              onClick={() => changeLandingKind(k)}
            >
              <Icon size={13} />
              {t(`landing.kind.${k}`)}
            </button>
          );
        })}
        <span className="flex-1" />
        <button className="text-dim hover:text-fg" onClick={cancelLanding} title={t("landing.close")}>
          <X size={14} />
        </button>
      </div>

      <div className="p-2 space-y-2">
        <Line label={t("landing.vehicle")}>
          {connected ? (
            <span className={kinds.length ? "text-fg" : "text-bad"}>{v && kinds.length ? t(`survey.vehicles.${planVehicleId(v)}`) : t("landing.planesOnly")}</span>
          ) : (
            <select className="input h-6 px-1 text-xs w-full" value={planFor} onChange={(e) => useSurveyPrefs.getState().set({ planFor: e.target.value })}>
              {PLAN_VEHICLES.filter((x) => x.v.family === "plane").map((x) => (
                <option key={x.id} value={x.id}>
                  {t(`survey.vehicles.${x.id}`)}
                </option>
              ))}
            </select>
          )}
        </Line>
        {connected && v?.vtol === null && <p className="text-warn">{t("landing.vtolUnknown")}</p>}

        <div className="grid grid-cols-2 gap-x-2 gap-y-1">
          <Field label={t("landing.approachAlt")} dim="alt" value={p.approachAlt} digits={0} onCommit={(x) => x > 0 && set({ approachAlt: x })} />
          {fw ? (
            <Field label={t("landing.landAlt")} dim="alt" value={p.landAlt} digits={1} onCommit={(x) => x >= 0 && x < p.approachAlt && set({ landAlt: x })} />
          ) : (
            <span />
          )}
          <Field label={fw ? t("landing.final") : t("landing.finalVtol")} dim="dist" value={p.final} digits={0} onCommit={(x) => x >= 20 && set({ final: x })} />
          {fw ? (
            <Field label={t("landing.slope")} unit="°" value={g.slope} digits={1} onCommit={(x) => x > 0 && set({ final: finalForSlope(p, x) })} />
          ) : (
            <span />
          )}
          <label className="flex flex-col gap-0.5">
            <span className="text-dim">{t("landing.heading")} (°)</span>
            <span className="flex gap-1">
              <NumBox value={p.heading} digits={0} onCommit={(x) => set({ heading: ((Math.round(x) % 360) + 360) % 360 })} />
              <button className="btn btn-ghost h-6 px-1 shrink-0 num" title={t("landing.reverse")} onClick={() => set({ heading: (p.heading + 180) % 360 })}>
                ⇅
              </button>
            </span>
          </label>
          {p.loiter && <Field label={t("landing.radius")} dim="dist" value={p.radius} digits={0} onCommit={(x) => x >= 10 && set({ radius: x })} />}
        </div>

        <div className="flex flex-col gap-1">
          <Check label={t("landing.loiter")} title={t("landing.loiterHelp")} value={p.loiter} onChange={(x) => set({ loiter: x })} />
          {p.loiter && (
            <div className="flex gap-1 ps-5">
              <button className={`btn h-6 px-2 flex-1 ${!p.ccw ? "btn-primary" : ""}`} onClick={() => set({ ccw: false })} title={t("landing.cw")}>
                <RotateCw size={12} /> {t("landing.cwShort")}
              </button>
              <button className={`btn h-6 px-2 flex-1 ${p.ccw ? "btn-primary" : ""}`} onClick={() => set({ ccw: true })} title={t("landing.ccw")}>
                <RotateCcw size={12} /> {t("landing.ccwShort")}
              </button>
            </div>
          )}
          {hasCamera && <Check label={t("landing.stopCamera")} title={t("landing.stopCameraHelp")} value={prefs.stopCamera} onChange={(x) => prefs.set({ stopCamera: x })} />}
          {frames.length > 1 && (
            <label className="flex items-center justify-between gap-2">
              <span className="text-dim">{t("survey.frame")}</span>
              <select className="input h-6 px-1 text-xs" value={frames.includes(prefs.frame) ? prefs.frame : 3} onChange={(e) => prefs.set({ frame: Number(e.target.value) })}>
                {frames.map((f) => (
                  <option key={f} value={f}>
                    {t(f === 10 ? "plan.frame.terrain" : "plan.frame.relative")}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 rounded-md bg-bg/60 border border-line px-2 py-1.5 num">
          {fw ? <Stat label={t("landing.stats.slope")} value={isolate(`${g.slope.toFixed(1)}°`)} warn={warnings.includes("refused") || warnings.includes("steep") || warnings.includes("shallow")} /> : <Stat label={t("landing.stats.descent")} value={t("landing.stats.vertical")} />}
          <Stat label={t("landing.stats.course")} value={isolate(`${Math.round(p.heading)}°`)} />
          <Stat label={t("landing.stats.final")} value={fmtDist(p.final)} warn={warnings.includes("shortVtol")} />
          <Stat label={t("landing.stats.loiterDist")} value={fmtDist(g.loiterDist)} />
        </div>
        {warnings.map((w) => (
          <p key={w} className="text-warn leading-snug">
            {t(`landing.warn.${w}`, { max: maxSlope })}
          </p>
        ))}
        {px4 && fw && <p className="text-dim leading-snug">{t("landing.px4Slope")}</p>}
        {!connected && v?.firmware === "ardupilot" && <p className="text-dim leading-snug">{t("landing.rtlNote")}</p>}
        {rtlParam && rtlOff && !justSet && (
          <div className="flex items-start gap-2 rounded-md border border-line px-2 py-1.5">
            <p className={`leading-snug flex-1 ${px4 ? "text-dim" : "text-warn"}`}>{t(px4 ? "landing.rtlOffPx4" : "landing.rtlOff")}</p>
            <button
              className="btn h-6 px-2 shrink-0"
              onClick={async () => {
                const ok = await run(core.setParam(rtlParam, px4 ? 1 : 2), "landing.rtlSet");
                if (ok !== undefined) setJustSet(true);
              }}
            >
              {t("landing.rtlUse")}
            </button>
          </div>
        )}
      </div>

      {/* Stays in sight while the rest scrolls: what is on the map isn't in the plan before this. */}
      <div className="sticky bottom-0 z-10 bg-panel border-t border-line p-2 flex gap-1.5">
        <button className="btn btn-primary h-7 px-3 flex-1" disabled={!kinds.includes(p.kind)} onClick={insert}>
          {updating ? t("landing.update") : t("landing.insert")}
        </button>
        <button className="btn h-7 px-3" onClick={cancelLanding}>
          {block ? t("landing.done") : t("common.cancel")}
        </button>
      </div>
    </div>
  );
}
