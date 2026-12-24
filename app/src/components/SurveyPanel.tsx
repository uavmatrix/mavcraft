// The survey card on the Plan map: pattern, camera, overlap, altitude/GSD,
// angle, speed and trigger settings, with live stats. The area is shaped on
// the map (surveyLayer.ts); Insert puts the items into the mission, and the
// card stays open so the survey can be tweaked and updated in place.
import { asPartOfLastStep, takeReplayedPlanFor } from "../lib/planHistory";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import i18n from "../i18n";
import { Ban, BatteryMedium, Camera as CameraIcon, ChevronDown, ChevronLeft, ChevronRight, Grid3x3, Loader, Loader2, Mountain, Plus, RotateCw, Route, Ruler, Save, Shield, SlidersHorizontal, Square, TowerControl, Trash2, X, type LucideIcon } from "lucide-react";
import { inTauri } from "../lib/core";
import { groundElevation } from "../lib/offline";
import { useGeo, type FenceZone } from "../lib/geofence";
import { destination } from "../lib/mapTools";
import { batteryParams } from "../lib/missionStats";
import { useEnergy, vehicleKey } from "../lib/energyLearn";
import { libraryApi, refreshLibrary } from "../lib/missionLibrary";
import { FollowError, type FollowResult } from "../lib/terrainFollow";
import { useFieldKeys } from "../lib/fieldKeys";
import { parseMeasureText, parseNumberText } from "../lib/numberText";
import { useApp } from "../lib/store";
import { fmtDist, fromDisplay, toDisplay, unitOf, useUnits, type Dim } from "../lib/units";
import { fmtDuration } from "../lib/mission";
import {
  AREA_PATTERNS,
  CAMERAS,
  PLAN_VEHICLES,
  altForGsd,
  cameraById,
  followOn,
  framesFor,
  kindsFor,
  longestEdgeAngle,
  planProblem,
  planVehicleId,
  takeoffProblem,
  type SurveyKind,
  type LatLon,
  type SurveySettings,
  TOO_LONG_S,
} from "../lib/survey";
import { addRing, applyVehicleDefaults, cancelSurvey, changeKind, commitSurvey, currentVehicle, followPlaced, insertion, placeSurvey, previewPlan, removeRing, ringsOf, sortieMissions, useSurvey, useSurveyPrefs } from "../lib/surveyState";
import { drawRing, drawSurvey } from "../lib/planDraw";
import { isolate } from "../lib/bidi";

export const KIND_ICON = { grid: Grid3x3, corridor: Route, structure: TowerControl } as const;

/** The survey kinds the plan's vehicle can fly, and that vehicle (none when nothing is picked). */
export function useSurveyKinds() {
  const vehicleSeen = useApp((s) => s.vehicleSeen);
  const profile = useApp((s) => s.profile);
  const planFor = useSurveyPrefs((s) => s.planFor);
  // Re-read whenever the vehicle (or the offline pick) changes.
  const { v } = useMemo(() => currentVehicle(), [vehicleSeen, profile, planFor]); // eslint-disable-line react-hooks/exhaustive-deps
  return { v, kinds: v ? kindsFor(v) : [] };
}

/** The "+ Survey" toolbar button with its pattern menu. */
export function SurveyMenu() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { v, kinds } = useSurveyKinds();
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <button className="btn btn-ghost h-6 px-1.5" onClick={() => setOpen(!open)} title={t("survey.menuTitle")}>
        +{t("survey.button")} <ChevronDown size={11} />
      </button>
      {open && (
        <div className="absolute bottom-full mb-1 start-0 z-50 min-w-[210px] rounded-md border border-line bg-panel shadow-xl py-1 text-xs">
          {(["grid", "corridor", "structure"] as SurveyKind[]).map((k) => {
            const Icon = KIND_ICON[k];
            const ok = kinds.includes(k);
            return (
              <button
                key={k}
                disabled={!ok}
                className="w-full flex items-start gap-2 px-2.5 py-1.5 text-start hover:bg-raised disabled:opacity-40 disabled:hover:bg-transparent"
                onClick={() => {
                  drawSurvey(k);
                  setOpen(false);
                }}
              >
                <Icon size={14} className="mt-0.5 text-primary shrink-0" />
                <span>
                  <b className="block font-medium">{t(`survey.kind.${k}`)}</b>
                  <span className="text-dim">{ok ? t(`survey.kindHelp.${k}`) : v ? t("survey.needsHover") : t("survey.noVehicle")}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The survey card, shown while a survey is being edited. */
export function SurveyPanel({ sel }: { sel: number[] }) {
  const { t } = useTranslation();
  const shape = useSurvey((s) => s.shape);
  const block = useSurvey((s) => s.block);
  const sortie = useSurvey((s) => s.sortie);
  const busy = useSurvey((s) => s.busy);
  const s = useSurveyPrefs();
  const mission = useApp((a) => a.mission);
  const vehicleSeen = useApp((a) => a.vehicleSeen);
  const profile = useApp((a) => a.profile);
  const zones = useGeo((g) => g.zones);
  useUnits((u) => `${u.dist}${u.alt}${u.speed}`);
  const [specs, setSpecs] = useState(false);
  const { v, connected } = useMemo(() => currentVehicle(), [vehicleSeen, profile, s.planFor]); // eslint-disable-line react-hooks/exhaustive-deps
  const battery = useBatteryMinutes();

  // A different vehicle gets its own speed and turnaround.
  const vid = v ? planVehicleId(v) : "";
  const lastVid = useRef(vid);
  useEffect(() => {
    // Picked here: one undo step with the pick. Put back by undo/redo: the restored settings stay.
    const replayed = takeReplayedPlanFor(s.planFor);
    if (v && vid !== lastVid.current && !replayed) {
      if (connected) applyVehicleDefaults(v);
      else asPartOfLastStep(() => applyVehicleDefaults(v));
    }
    lastVid.current = vid;
  }, [vid, v]); // eslint-disable-line react-hooks/exhaustive-deps

  const plan = useMemo(() => (shape ? previewPlan(mission, shape, s, block, sel, v).plan : null), [shape, s, mission, block, sel, v]);
  const flights = plan?.sorties?.length ?? 0;
  const k = flights ? Math.min(sortie, flights - 1) : 0;

  // Terrain following: read the ground for the flight that Insert would write, a moment after the last change.
  const [terrain, setTerrain] = useState<{ key: string; r: FollowResult | null; err: string | null } | null>(null);
  const elevProvider = useApp((a) => a.settings.elevationProvider);
  const following = !!shape && followOn(s, shape.kind, v);
  // Read again when the mission's rows (their params time holds), the elevation source or anything else that moves the heights changes.
  const tKey = shape && following && v ? JSON.stringify([shape, s, mission.map((it) => [it.command, it.frame, it.param1, it.param2, it.param3, it.param4, it.x, it.y, it.z]), block, sel, k, vid, elevProvider]) : "";
  useEffect(() => {
    if (!tKey || !shape || !v) return;
    let gone = false;
    const id = window.setTimeout(() => {
      const r = placeSurvey(mission, shape, s, v, block, sel, k);
      followPlaced(r, s, groundElevation)
        .then((f) => !gone && setTerrain({ key: tKey, r: f.follow, err: null }))
        .catch((e) => !gone && setTerrain({ key: tKey, r: null, err: followError(e) }));
    }, 450);
    return () => {
      gone = true;
      window.clearTimeout(id);
    };
  }, [tKey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!shape || !plan) return null;
  const st = plan.stats;
  const kind = shape.kind;
  const set = (p: Partial<SurveySettings & { planFor: string }>) => s.set(p);
  const setCam = (p: Partial<SurveySettings["camera"]>) => s.set({ camera: { ...s.camera, ...p }, cameraId: "custom" });
  const frames = v ? framesFor(v) : [3];
  const ground = v?.family === "ground";
  const updating = block !== null && insertion(mission, block, sel).remove > 0;
  const tkProblem = v ? takeoffProblem(v) : null;
  const grid = kind === "grid";
  const lanes = grid ? s.pattern === "lanes" : kind === "corridor";
  const rings = ringsOf(shape);
  const exclusions = zones.filter((z) => !z.inclusion);
  const so = plan.sorties?.[k];
  const tNow = terrain && terrain.key === tKey ? terrain : null;
  const camSummary = s.useCamera ? `${s.cameraId === "custom" ? t("survey.customCamera") : (cameraById(s.cameraId)?.name ?? "")}` : t("survey.manual");
  // Altitude reference: the vehicle's frames, plus following the ground from elevation data.
  const altRef = s.terrainFollow ? "follow" : String(frames.includes(s.frame) ? s.frame : 3);

  const insert = async () => {
    const r = await commitSurvey(sel, groundElevation);
    if (r.ok) {
      const what = flights ? t("survey.split.flightN", { n: k + 1, total: flights }) : "";
      useApp.getState().toast("ok", `${t(updating ? "survey.updated" : "survey.inserted", { count: r.count })}${what ? ` · ${what}` : ""}`);
    } else if (r.error) useApp.getState().toast("warn", followError(r.error));
  };
  const saveAll = async () => {
    try {
      const all = await sortieMissions(groundElevation);
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      for (let i = 0; i < all.length; i++) {
        await libraryApi.save({ site: "", name: `${t("survey.split.saveName", { date: stamp })} · ${t("survey.split.flightN", { n: i + 1, total: all.length })}`, items: all[i], overwrite: false });
      }
      void refreshLibrary();
      useApp.getState().toast("ok", t("survey.split.saved", { n: all.length }));
    } catch (e) {
      useApp.getState().toast("warn", followError(e));
    }
  };

  return (
    <div
      data-testid="survey-panel"
      className="absolute end-3 top-3 z-600 w-[308px] max-h-[calc(100%-24px)] overflow-y-auto rounded-xl border border-line bg-panel/95 backdrop-blur shadow-2xl text-xs"
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      {/* header: pattern tabs */}
      <div className="flex items-center gap-1 px-2 h-10 border-b border-line sticky top-0 bg-panel z-10">
        {(["grid", "corridor", "structure"] as SurveyKind[]).map((kk) => {
          const Icon = KIND_ICON[kk];
          const ok = !v || kindsFor(v).includes(kk);
          return (
            <button
              key={kk}
              disabled={!ok}
              title={ok ? t(`survey.kindHelp.${kk}`) : t("survey.needsHover")}
              className={`h-6 px-1.5 rounded flex items-center gap-1 ${kind === kk ? "bg-primary/20 text-primary" : "text-muted hover:text-fg"} disabled:opacity-35`}
              onClick={() => changeKind(kk)}
            >
              <Icon size={13} />
              {t(`survey.kind.${kk}`)}
            </button>
          );
        })}
        <span className="flex-1" />
        <button className="text-dim hover:text-fg" onClick={cancelSurvey} title={t("survey.close")}>
          <X size={14} />
        </button>
      </div>

      <div className="px-3 pt-2.5 pb-1 space-y-2.5">
        {/* vehicle */}
        <Line label={t("survey.vehicle")}>
          {connected ? (
            <span className={v ? "text-fg" : "text-bad"}>{v ? t(`survey.vehicles.${planVehicleId(v)}`) : t("survey.unsupported")}</span>
          ) : (
            <select className="input h-6 px-1 text-xs w-full" value={s.planFor} onChange={(e) => set({ planFor: e.target.value })}>
              {PLAN_VEHICLES.map((p) => (
                <option key={p.id} value={p.id}>
                  {t(`survey.vehicles.${p.id}`)}
                </option>
              ))}
            </select>
          )}
        </Line>
        {connected && v?.family === "plane" && v.vtol === null && <p className="text-warn">{t("survey.vtolUnknown")}</p>}

        {/* area pattern */}
        {grid && (
          <div className="space-y-1">
            <div className="seg seg-quiet w-full" data-testid="survey-pattern">
              {AREA_PATTERNS.map((p) => {
                const Icon = PATTERN_ICON[p];
                return (
                  <button
                    key={p}
                    data-testid={`survey-pattern-${p}`}
                    className="flex-1 flex items-center justify-center gap-1.5"
                    data-on={s.pattern === p}
                    title={t(`survey.pattern.help.${p}`)}
                    onClick={() => set({ pattern: p })}
                  >
                    <Icon size={12} />
                    {t(`survey.pattern.${p}`)}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {(!s.useCamera || ground) && (
          <div className="grid grid-cols-2 gap-x-2 gap-y-1">
            <Field
              label={kind === "structure" ? t("survey.layerSpacing") : grid && s.pattern !== "lanes" ? t("survey.ringSpacing") : t("survey.laneSpacing")}
              dim="dist"
              value={s.laneSpacing}
              digits={1}
              onCommit={(x) => x > 0 && set({ laneSpacing: x })}
            />
            <Field label={t("survey.triggerDist")} dim="dist" value={s.triggerDist} digits={1} onCommit={(x) => x > 0 && set({ triggerDist: x })} />
          </div>
        )}

        {/* altitude and shape */}
        <div className="grid grid-cols-2 gap-x-2 gap-y-1">
          {kind !== "structure" && !ground && <Field label={s.terrainFollow ? t("survey.follow.agl") : t("survey.alt")} dim="alt" value={s.alt} digits={1} onCommit={(x) => x > 0 && set({ alt: x })} />}
          {kind !== "structure" && !ground && s.useCamera && (
            <Field label={t("survey.gsd")} unit="cm/px" value={st.geo?.gsd ?? 0} digits={2} onCommit={(x) => x > 0 && set({ alt: +altForGsd(s.camera, x).toFixed(1) })} />
          )}
          {grid && s.pattern === "lanes" && (
            <label className="flex flex-col gap-0.5">
              <span className="text-dim">{t("survey.angle")}</span>
              <span className="flex gap-1">
                <NumBox value={s.angle} digits={0} onCommit={(x) => set({ angle: ((Math.round(x) % 360) + 360) % 360 })} />
                <button className="btn btn-ghost h-6 w-6 p-0 shrink-0" title={t("survey.bestAngle")} onClick={() => set({ angle: longestEdgeAngle(shape.pts) })}>
                  <RotateCw size={12} />
                </button>
              </span>
            </label>
          )}
          {grid && s.pattern === "perimeter" && <Field label={t("survey.pattern.loops")} unit="#" value={s.loops} digits={0} onCommit={(x) => x >= 1 && set({ loops: Math.min(50, Math.round(x)) })} />}
          {kind === "corridor" && <Field label={t("survey.width")} dim="dist" value={s.width} digits={1} onCommit={(x) => x > 0 && set({ width: x })} />}
          {kind === "structure" && (
            <>
              <Field label={t("survey.radius")} dim="dist" value={shape.radius} digits={1} onCommit={(x) => x > 0 && useSurvey.getState().set({ shape: { ...shape, radius: x } })} />
              <Field label={t("survey.standoff")} dim="dist" value={s.standoff} digits={1} onCommit={(x) => x > 0 && set({ standoff: x })} />
              <Field label={t("survey.bottomAlt")} dim="alt" value={s.bottomAlt} digits={1} onCommit={(x) => x > 0 && set({ bottomAlt: x })} />
              <Field label={t("survey.topAlt")} dim="alt" value={s.topAlt} digits={1} onCommit={(x) => x > 0 && set({ topAlt: x })} />
            </>
          )}
          {lanes && <Field label={t("survey.turnaround")} dim="dist" value={s.turnaround} digits={0} onCommit={(x) => x >= 0 && set({ turnaround: x })} />}
          <Field label={t("survey.speed")} dim="speed" value={s.speed} digits={1} onCommit={(x) => x > 0 && set({ speed: x })} />
          {kind !== "structure" && !ground && (
            <label className="flex flex-col gap-0.5 col-span-2">
              <span className="text-dim">{t("survey.frame")}</span>
              <select
                data-testid="survey-altref"
                className="input h-6 px-1 text-xs"
                value={altRef}
                onChange={(e) => (e.target.value === "follow" ? set({ terrainFollow: true }) : set({ terrainFollow: false, frame: Number(e.target.value) }))}
              >
                {frames.map((fr) => (
                  <option key={fr} value={fr}>
                    {t(fr === 10 ? "survey.follow.terrainFrame" : "plan.frame.relative")}
                  </option>
                ))}
                <option value="follow">{t("survey.follow.option")}</option>
              </select>
            </label>
          )}
          {kind === "structure" && frames.length > 1 && (
            <label className="flex flex-col gap-0.5">
              <span className="text-dim">{t("survey.frame")}</span>
              <select className="input h-6 px-1 text-xs" value={frames.includes(s.frame) ? s.frame : 3} onChange={(e) => set({ frame: Number(e.target.value), terrainFollow: false })}>
                {frames.map((fr) => (
                  <option key={fr} value={fr}>
                    {t(fr === 10 ? "plan.frame.terrain" : "plan.frame.relative")}
                  </option>
                ))}
              </select>
            </label>
          )}
          {s.terrainFollow && kind !== "structure" && !ground && (
            <>
              <Field label={t("survey.follow.tolerance")} dim="alt" value={s.followTolerance} digits={1} onCommit={(x) => x >= 0.5 && set({ followTolerance: x })} />
              <Field label={t("survey.follow.step")} dim="dist" value={s.followStep} digits={0} onCommit={(x) => x >= 2 && set({ followStep: x })} />
            </>
          )}
        </div>
        {s.terrainFollow && kind !== "structure" && !ground && (
          <p data-testid="survey-terrain" className={`leading-snug ${tNow?.err ? "text-bad" : "text-dim"}`}>
            <Mountain size={11} className="inline -mt-0.5 me-1" />
            {!tNow ? (
              t("survey.follow.reading")
            ) : tNow.err ? (
              tNow.err
            ) : tNow.r ? (
              t("survey.follow.result", {
                added: tNow.r.added,
                low: `${fmtSigned(tNow.r.groundMin)}`,
                high: `${fmtSigned(tNow.r.groundMax)}`,
                unit: unitOf("alt"),
              })
            ) : null}
          </p>
        )}

        {/* camera */}
        {!ground && (
          <Part id="camera" title={t("survey.camera")} icon={CameraIcon} summary={camSummary}>
            <div className="seg seg-quiet w-full">
              <button className="flex-1" data-on={s.useCamera} onClick={() => set({ useCamera: true })}>
                {t("survey.fromCamera")}
              </button>
              <button className="flex-1" data-on={!s.useCamera} onClick={() => set({ useCamera: false })}>
                {t("survey.manual")}
              </button>
            </div>
            {s.useCamera && (
              <>
                <div className="flex gap-1">
                  <select
                    className="input h-6 px-1 text-xs flex-1 min-w-0"
                    value={s.cameraId}
                    onChange={(e) => {
                      const c = cameraById(e.target.value);
                      if (c) {
                        const { id: _id, name: _name, ...spec } = c;
                        set({ cameraId: c.id, camera: spec });
                      } else set({ cameraId: "custom" });
                    }}
                  >
                    {CAMERAS.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                    <option value="custom">{t("survey.customCamera")}</option>
                  </select>
                  <button className="btn btn-ghost h-6 px-1.5" onClick={() => setSpecs(!specs)} title={t("survey.specs")}>
                    <ChevronDown size={12} className={specs ? "rotate-180" : ""} />
                  </button>
                </div>
                {specs && (
                  <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                    <Field label={t("survey.sensorW")} unit="mm" value={s.camera.sensorW} digits={2} onCommit={(x) => x > 0 && setCam({ sensorW: x })} />
                    <Field label={t("survey.sensorH")} unit="mm" value={s.camera.sensorH} digits={2} onCommit={(x) => x > 0 && setCam({ sensorH: x })} />
                    <Field label={t("survey.imageW")} unit="px" value={s.camera.imageW} digits={0} onCommit={(x) => x > 0 && setCam({ imageW: Math.round(x) })} />
                    <Field label={t("survey.imageH")} unit="px" value={s.camera.imageH} digits={0} onCommit={(x) => x > 0 && setCam({ imageH: Math.round(x) })} />
                    <Field label={t("survey.focal")} unit="mm" value={s.camera.focal} digits={2} onCommit={(x) => x > 0 && setCam({ focal: x })} />
                    <Field label={t("survey.minInterval")} unit="s" value={s.camera.minInterval} digits={1} onCommit={(x) => x >= 0 && setCam({ minInterval: x })} />
                  </div>
                )}
                <div className="seg seg-quiet w-full">
                  <button className="flex-1" data-on={!s.portrait} onClick={() => set({ portrait: false })}>
                    {t("survey.landscape")}
                  </button>
                  <button className="flex-1" data-on={s.portrait} onClick={() => set({ portrait: true })}>
                    {t("survey.portrait")}
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                  <Field label={t("survey.frontlap")} unit="%" value={s.frontlap} digits={0} onCommit={(x) => set({ frontlap: clamp(x, 0, 95) })} />
                  <Field label={t("survey.sidelap")} unit="%" value={s.sidelap} digits={0} onCommit={(x) => set({ sidelap: clamp(x, 0, 95) })} />
                </div>
              </>
            )}
          </Part>
        )}
        {/* options */}
        <Part id="options" title={t("survey.options")} icon={SlidersHorizontal}>
          {grid && s.pattern === "lanes" && <Check label={t("survey.crosshatch")} value={s.crosshatch} onChange={(x) => set({ crosshatch: x })} />}
          {grid && s.pattern === "spiral" && <Check label={t("survey.pattern.spiralOut")} value={s.spiralOut} onChange={(x) => set({ spiralOut: x })} />}
          {s.useCamera && !ground && <Check label={t("survey.autoSpeed")} title={t("survey.autoSpeedHelp")} value={s.autoSpeed} onChange={(x) => set({ autoSpeed: x })} />}
          <Check label={t("survey.trigger")} title={t("survey.triggerHelp")} value={s.trigger} onChange={(x) => set({ trigger: x })} />
          {s.trigger && <Check label={t("survey.triggerInTurns")} value={s.triggerInTurns} onChange={(x) => set({ triggerInTurns: x })} />}
          {!ground && (
            <Check
              label={t("survey.takeoffReturn")}
              title={tkProblem === "vtolUnknown" ? t("survey.vtolUnknown") : t("survey.takeoffReturnHelp")}
              value={s.takeoffReturn}
              onChange={(x) => set({ takeoffReturn: x })}
            />
          )}
        </Part>

        {/* areas and no-fly zones */}
        {kind !== "structure" && (
          <Part id="areas" title={t("survey.areas.title")} icon={Ban} summary={rings.length > 1 ? String(rings.length) : undefined} open={rings.length > 1 || !!st.blocked}>
            <div className="space-y-0.5" data-testid="survey-rings">
              {rings.map((r) => (
                <div key={r.ref} className="flex items-center gap-1.5 h-5">
                  <span className={`w-2.5 h-2.5 rounded-sm shrink-0 ${r.hole ? "bg-bad/70" : "bg-primary/70"}`} />
                  <span className="flex-1 truncate">
                    {r.hole ? t("survey.areas.hole", { n: -r.ref }) : kind === "corridor" ? t("survey.areas.line") : t("survey.areas.area", { n: r.ref + 1 })}
                  </span>
                  <span className="text-dim num">{t("survey.areas.points", { n: r.pts.length })}</span>
                  {r.ref !== 0 ? (
                    <button className="text-dim hover:text-bad" title={t("survey.areas.remove")} onClick={() => removeRing(r.ref)}>
                      <Trash2 size={12} />
                    </button>
                  ) : (
                    <span className="w-3" />
                  )}
                </div>
              ))}
            </div>
            <div className="flex flex-wrap gap-1">
              {grid && (
                <button className="btn h-6 px-2 gap-1" data-testid="survey-add-area" onClick={() => drawRing(false)} title={t("survey.areas.addAreaHelp")}>
                  <Plus size={11} />
                  {t("survey.areas.addArea")}
                </button>
              )}
              <button className="btn h-6 px-2 gap-1" data-testid="survey-add-hole" onClick={() => drawRing(true)} title={t("survey.areas.addHoleHelp")}>
                <Plus size={11} />
                {t("survey.areas.addHole")}
              </button>
              {exclusions.length > 0 && (
                <button className="btn h-6 px-2 gap-1" onClick={() => fenceHoles(exclusions).forEach((h) => addRing(true, h))} title={t("survey.areas.fromFenceHelp")}>
                  <Shield size={11} />
                  {t("survey.areas.fromFence", { n: exclusions.length })}
                </button>
              )}
            </div>
            {(shape.holes?.length ?? 0) > 0 && (
              <div className="grid grid-cols-2 gap-x-2">
                <Field label={t("survey.areas.margin")} dim="dist" value={s.holeMargin} digits={0} onCommit={(x) => x >= 0 && set({ holeMargin: x })} />
              </div>
            )}
            {st.blocked && <p className="text-bad">{t("survey.areas.blocked")}</p>}
          </Part>
        )}

        {/* one flight per battery (not rovers and boats: they have no return to budget around) */}
        {kind !== "structure" && !ground && (
          <Part id="split" title={t("survey.split.title")} icon={BatteryMedium} summary={s.split && flights > 0 ? t("survey.split.flightN", { n: k + 1, total: flights }) : undefined}>
            <Check label={t("survey.split.on")} title={t("survey.split.help")} value={s.split} onChange={(x) => {
                useSurvey.getState().set({ sortie: 0 });
                set({ split: x });
              }} />
            {s.split && (
              <>
                <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                  <Field label={t("survey.split.minutes")} unit="min" value={s.splitMinutes} digits={1} onCommit={(x) => x > 0 && set({ splitMinutes: x })} />
                  <Field label={t("survey.split.reserve")} unit="%" value={s.splitReserve} digits={0} onCommit={(x) => x >= 0 && x <= 90 && set({ splitReserve: x })} />
                </div>
                {battery !== null && (
                  <button className="btn btn-ghost h-6 px-1.5 gap-1" onClick={() => set({ splitMinutes: +battery.toFixed(1) })} title={t("survey.split.fromBatteryHelp")}>
                    <BatteryMedium size={12} />
                    {t("survey.split.fromBattery", { min: battery.toFixed(1) })}
                  </button>
                )}
                {plan.splitNoHome ? (
                  <p className="text-bad">{t("survey.split.noHome")}</p>
                ) : plan.splitTooShort ? (
                  <p className="text-bad">{t("survey.split.tooShort")}</p>
                ) : so ? (
                  <div className="rounded-md border border-line bg-bg/60 px-2 py-1.5 space-y-1" data-testid="survey-flights">
                    <div className="flex items-center gap-1">
                      <button className="btn btn-ghost h-5 w-5 p-0" disabled={k === 0} onClick={() => useSurvey.getState().set({ sortie: k - 1 })} title={t("survey.split.prev")}>
                        <ChevronLeft size={12} />
                      </button>
                      <b className="flex-1 text-center">{t("survey.split.flightN", { n: k + 1, total: flights })}</b>
                      <button className="btn btn-ghost h-5 w-5 p-0" disabled={k >= flights - 1} onClick={() => useSurvey.getState().set({ sortie: k + 1 })} title={t("survey.split.next")}>
                        <ChevronRight size={12} />
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 num">
                      <Stat label={t("survey.stats.time")} value={fmtDuration(so.time)} />
                      <Stat label={t("survey.stats.distance")} value={fmtDist(so.distance)} />
                      <Stat label={t("survey.stats.photos")} value={s.trigger ? String(so.photos) : "—"} />
                      <Stat label={t("survey.split.passes")} value={String(so.passes.length)} />
                    </div>
                    <p className="text-dim leading-snug">{t("survey.split.howTo")}</p>
                  </div>
                ) : (
                  <p className="text-dim">{t("survey.split.oneFlight")}</p>
                )}
              </>
            )}
          </Part>
        )}

        <Part id="numbers" title={t("survey.numbers")} icon={Ruler}>
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 num">
          {kind === "structure" ? <Stat label={t("survey.stats.layers")} value={String(st.layers)} /> : <Stat label={lanes ? t("survey.stats.lanes") : t("survey.stats.passes")} value={String(st.lanes)} />}
          <Stat label={t("survey.stats.speed")} value={`${toDisplay("speed", st.speed).toFixed(1)} ${unitOf("speed")}`} warn={st.speed < s.speed - 0.05} title={st.speed < s.speed - 0.05 ? t("survey.stats.slowed") : undefined} />
          <Stat label={kind === "structure" ? t("survey.stats.layerSpacing") : t("survey.stats.spacing")} value={fmtDist(st.laneSpacing)} />
          <Stat label={t("survey.stats.trigger")} value={fmtDist(st.triggerDist)} />
          {st.geo && <Stat label={t("survey.stats.gsd")} value={`${st.geo.gsd.toFixed(2)} cm/px`} />}
          {st.geo && <Stat label={t("survey.stats.footprint")} value={isolate(`${st.geo.across.toFixed(0)}×${st.geo.along.toFixed(0)} m`)} />}
          {flights > 0 && <Stat label={t("survey.split.flights")} value={String(flights)} />}
        </div>
        </Part>
      </div>

      {/* What it comes to, and putting it in the mission: always in view. */}
      <div className="sticky bottom-0 z-10 bg-panel border-t border-line px-3 py-2.5 space-y-2">
        <div className="flex flex-wrap justify-between gap-x-2 num text-[13px] whitespace-nowrap" data-testid="survey-sum">
          <span title={t("survey.stats.area")}>{fmtArea(st.area)}</span>
          <span title={t("survey.stats.distance")}>{fmtDist(st.distance)}</span>
          <span title={t("survey.stats.time")}>{fmtDuration(st.time)}</span>
          {s.trigger && (
            <span title={t("survey.stats.photos")} className="flex items-center gap-1">
              <CameraIcon size={12} className="text-dim" />
              {st.photos}
            </span>
          )}
        </div>
        {plan.passes.length === 0 && <p className="text-warn">{t("survey.empty")}</p>}
        {st.time > TOO_LONG_S && (
          <p className="text-warn" data-testid="survey-too-big">
            {t("survey.tooBig", { h: Math.round(st.time / 3600) })}
          </p>
        )}
        <div className="flex gap-1.5">
          <button
            data-testid="survey-insert"
            className="btn btn-primary h-8 px-3 flex-1 gap-1"
            disabled={!v || plan.passes.length === 0 || busy || !!planProblem(plan) || (following && !!tNow?.err)}
            onClick={() => void insert()}
          >
            {busy && <Loader2 size={12} className="animate-spin" />}
            {flights ? (updating ? t("survey.split.updateN", { n: k + 1 }) : t("survey.split.insertN", { n: k + 1 })) : updating ? t("survey.update") : t("survey.insert")}
          </button>
          <button className="btn h-8 px-3" onClick={cancelSurvey}>
            {block ? t("survey.done") : t("common.cancel")}
          </button>
        </div>
        {flights > 1 && inTauri && (
          <button className="btn btn-ghost h-6 px-1.5 gap-1 w-full justify-center" disabled={!!planProblem(plan) || (following && !!tNow?.err)} onClick={() => void saveAll()} title={t("survey.split.saveAllHelp")}>
            <Save size={12} />
            {t("survey.split.saveAll", { n: flights })}
          </button>
        )}
      </div>
    </div>
  );
}

const PATTERN_ICON = { lanes: Grid3x3, spiral: Loader, perimeter: Square } as const;

/** Heights against home with their sign, in the user's altitude unit. */
function fmtSigned(m: number): string {
  const v = Math.round(toDisplay("alt", m));
  return v > 0 ? `+${v}` : String(v);
}

function followError(e: unknown): string {
  const t = (k: string) => i18n.t(k);
  if (e instanceof FollowError && e.reason === "tooLong") return i18n.t("survey.follow.tooLong", { min: (e.minutes ?? 0).toFixed(1) });
  if (e instanceof FollowError) return t(e.reason === "noHome" ? "survey.follow.noHome" : useApp.getState().settings.elevationProvider === "off" ? "survey.follow.off" : "survey.follow.noData");
  if (e === "blocked") return t("survey.areas.blocked");
  if (e === "tooShort") return t("survey.split.tooShort");
  if (e === "noHome") return t("survey.split.noHome");
  return String((e as { detail?: string })?.detail ?? e);
}

/** Exclusion fence zones as no-fly polygons (circles as 24 corners, drawn round the circle so none of it is left out). */
function fenceHoles(zones: FenceZone[]): LatLon[][] {
  const out = 1 / Math.cos(Math.PI / 24);
  return zones.map((z) => (z.kind === "circle" && z.points[0] ? Array.from({ length: 24 }, (_, i) => {
    const [lat, lon] = destination(z.points[0].lat, z.points[0].lon, Math.max(1, z.radius) * out, (i * 360) / 24);
    return { lat, lon };
  }) : z.points.map((p) => ({ lat: p.lat, lon: p.lon }))));
}

/** Flight time one full battery gives, minutes, from the pack size and the learned or typed current; null when unknown. */
function useBatteryMinutes(): number | null {
  const params = useApp((a) => a.params);
  const vehicleSeen = useApp((a) => a.vehicleSeen);
  const firmware = useApp((a) => a.t?.firmware ?? null);
  const cls = useApp((a) => a.t?.class ?? null);
  const sysid = useApp((a) => a.t?.sysid ?? 0);
  const learnedAll = useEnergy((e) => e.learned);
  const manualA = useEnergy((e) => e.manualA);
  return useMemo(() => {
    if (!vehicleSeen || !firmware) return null;
    const bp = batteryParams(params, firmware);
    const learned = learnedAll[vehicleKey({ firmware, class: cls, sysid })];
    const amps = manualA > 0 ? manualA : (learned?.amps ?? null);
    if (!bp.capacity || !amps) return null;
    return (bp.capacity / 1000 / amps) * 60;
  }, [vehicleSeen, firmware, params, learnedAll, manualA, cls, sysid]);
}

/** Which parts of the card are open: kept while the app runs, so the next survey opens the same way. */
const useParts = create<{ open: Record<string, boolean> }>(() => ({ open: {} }));

/** A part of the card that folds away, with what it holds beside its title. `open` opens it until the user folds it. */
function Part({ id, title, icon: Icon, summary, open: from = false, children }: { id: string; title: string; icon: LucideIcon; summary?: string; open?: boolean; children: React.ReactNode }) {
  const open = useParts((p) => p.open[id] ?? from);
  return (
    <div className="border-t border-line -mx-3 px-3">
      <button
        className="w-full h-9 flex items-center gap-2 text-start group"
        aria-expanded={open}
        onClick={() => useParts.setState((p) => ({ open: { ...p.open, [id]: !open } }))}
        data-testid={`survey-part-${id}`}
      >
        <Icon size={14} className="text-muted shrink-0" />
        <span className="font-medium text-[12.5px] whitespace-nowrap">{title}</span>
        <span className="flex-1 min-w-0 truncate text-end text-dim">{!open && summary}</span>
        <ChevronDown size={13} className={`shrink-0 text-dim group-hover:text-fg ${open ? "rotate-180" : ""}`} />
      </button>
      {open && <div className="pb-2.5 space-y-2">{children}</div>}
    </div>
  );
}

export function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[70px_1fr] items-center gap-2">
      <span className="text-dim">{label}</span>
      {children}
    </div>
  );
}

export function Stat({ label, value, warn, title }: { label: string; value: string; warn?: boolean; title?: string }) {
  return (
    <div className="flex justify-between gap-2" title={title}>
      <span className="text-dim">{label}</span>
      <b className={`font-semibold ${warn ? "text-warn" : "text-fg"}`}>{value}</b>
    </div>
  );
}

export function Check({ label, value, onChange, title }: { label: string; value: boolean; onChange: (v: boolean) => void; title?: string }) {
  return (
    <label className="flex items-center gap-1.5 cursor-pointer" title={title}>
      <input type="checkbox" className="accent-[var(--primary)]" checked={value} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

export function Field({ label, value, onCommit, digits = 1, dim, unit }: { label: string; value: number; onCommit: (v: number) => void; digits?: number; dim?: Dim; unit?: string }) {
  return (
    <label className="flex flex-col gap-0.5 min-w-0">
      <span className="text-dim truncate">
        {label} <span className="text-muted">({dim ? unitOf(dim) : unit})</span>
      </span>
      <NumBox value={value} digits={digits} dim={dim} onCommit={onCommit} />
    </label>
  );
}

/** A number box that commits on Enter or blur, in the user's units when `dim` is set (the value stays SI). `onCommit` may leave the value as it is, or take another one: the box shows what it is then. */
export function NumBox({ value: si, onCommit: take, digits, dim }: { value: number; onCommit: (v: number) => void; digits: number; dim?: Dim }) {
  const value = dim ? toDisplay(dim, si) : si;
  const shown = String(+value.toFixed(digits));
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const onCommit = (v: number) => {
    // First back to the old value: when that doesn't change, nothing else would.
    setText(shown);
    take(v);
  };
  const commit = () => {
    const n = dim ? parseMeasureText(text) : parseNumberText(text);
    if (n === null) setText(shown);
    else if (String(n) !== shown) onCommit(dim ? fromDisplay(dim, n) : n);
  };
  const keys = useFieldKeys(commit, () => setText(shown));
  return (
    <input
      className="input h-6 px-1 num text-end text-xs w-full min-w-0"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onFocus={(e) => e.target.select()}
      {...keys}
    />
  );
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

/** Area in m² / ha / km², or ft² / acres in imperial. */
export function fmtArea(m2: number): string {
  if (unitOf("dist") === "ft") {
    const ft2 = m2 * 10.7639;
    return ft2 >= 43560 ? `${(ft2 / 43560).toFixed(1)} ac` : `${Math.round(ft2)} ft²`;
  }
  if (m2 >= 1e6) return `${(m2 / 1e6).toFixed(2)} km²`;
  if (m2 >= 1e4) return `${(m2 / 1e4).toFixed(1)} ha`;
  return `${Math.round(m2)} m²`;
}
