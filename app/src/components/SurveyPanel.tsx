// The survey card on the Plan map: pattern, camera, overlap, altitude/GSD,
// angle, speed and trigger settings, with live stats. The area is shaped on
// the map (surveyLayer.ts); Insert puts the items into the mission, and the
// card stays open so the survey can be tweaked and updated in place.
import { asPartOfLastStep, takeReplayedPlanFor } from "../lib/planHistory";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Camera as CameraIcon, ChevronDown, Grid3x3, RotateCw, Route, TowerControl, X } from "lucide-react";
import { useApp } from "../lib/store";
import { fmtDist, fromDisplay, toDisplay, unitOf, useUnits, type Dim } from "../lib/units";
import { fmtDuration } from "../lib/mission";
import {
  CAMERAS,
  PLAN_VEHICLES,
  altForGsd,
  cameraById,
  framesFor,
  kindsFor,
  longestEdgeAngle,
  planSurvey,
  planVehicleId,
  takeoffProblem,
  type SurveyKind,
  type SurveySettings,
} from "../lib/survey";
import { applyVehicleDefaults, cancelSurvey, changeKind, commitSurvey, currentVehicle, insertion, startPoint, startSurvey, useSurvey, useSurveyPrefs } from "../lib/surveyState";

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
                  startSurvey(k);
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
  const s = useSurveyPrefs();
  const mission = useApp((a) => a.mission);
  const vehicleSeen = useApp((a) => a.vehicleSeen);
  const profile = useApp((a) => a.profile);
  useUnits((u) => `${u.dist}${u.alt}${u.speed}`);
  const [specs, setSpecs] = useState(false);
  const { v, connected } = useMemo(() => currentVehicle(), [vehicleSeen, profile, s.planFor]); // eslint-disable-line react-hooks/exhaustive-deps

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

  const plan = useMemo(() => {
    if (!shape) return null;
    const at = insertion(mission, block, sel).at;
    return planSurvey(shape, s, startPoint(mission, at));
  }, [shape, s, mission, block, sel]);

  if (!shape || !plan) return null;
  const st = plan.stats;
  const kind = shape.kind;
  const set = (p: Partial<SurveySettings & { planFor: string }>) => s.set(p);
  const setCam = (p: Partial<SurveySettings["camera"]>) => s.set({ camera: { ...s.camera, ...p }, cameraId: "custom" });
  const frames = v ? framesFor(v) : [3];
  const ground = v?.family === "ground";
  const updating = block !== null && insertion(mission, block, sel).remove > 0;
  const tkProblem = v ? takeoffProblem(v) : null;

  const insert = () => {
    const r = commitSurvey(sel);
    if (r.ok) useApp.getState().toast("ok", t(updating ? "survey.updated" : "survey.inserted", { count: r.count }));
  };

  return (
    <div
      className="absolute end-3 top-3 z-600 w-[300px] max-h-[calc(100%-24px)] overflow-y-auto rounded-lg border border-line bg-panel/95 backdrop-blur shadow-2xl text-xs"
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      {/* header: pattern tabs */}
      <div className="flex items-center gap-1 px-2 h-8 border-b border-line sticky top-0 bg-panel z-10">
        {(["grid", "corridor", "structure"] as SurveyKind[]).map((k) => {
          const Icon = KIND_ICON[k];
          const ok = !v || kindsFor(v).includes(k);
          return (
            <button
              key={k}
              disabled={!ok}
              title={ok ? t(`survey.kindHelp.${k}`) : t("survey.needsHover")}
              className={`h-6 px-1.5 rounded flex items-center gap-1 ${kind === k ? "bg-primary/20 text-primary" : "text-muted hover:text-fg"} disabled:opacity-35`}
              onClick={() => changeKind(k)}
            >
              <Icon size={13} />
              {t(`survey.kind.${k}`)}
            </button>
          );
        })}
        <span className="flex-1" />
        <button className="text-dim hover:text-fg" onClick={cancelSurvey} title={t("survey.close")}>
          <X size={14} />
        </button>
      </div>

      <div className="p-2 space-y-2">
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

        {/* camera */}
        {!ground && (
          <Section title={t("survey.camera")} icon={<CameraIcon size={12} />}>
            <div className="flex gap-1">
              <button className={`btn h-6 px-2 flex-1 ${s.useCamera ? "btn-primary" : ""}`} onClick={() => set({ useCamera: true })}>
                {t("survey.fromCamera")}
              </button>
              <button className={`btn h-6 px-2 flex-1 ${!s.useCamera ? "btn-primary" : ""}`} onClick={() => set({ useCamera: false })}>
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
                <div className="flex gap-1">
                  <button className={`btn h-6 px-2 flex-1 ${!s.portrait ? "btn-primary" : ""}`} onClick={() => set({ portrait: false })}>
                    {t("survey.landscape")}
                  </button>
                  <button className={`btn h-6 px-2 flex-1 ${s.portrait ? "btn-primary" : ""}`} onClick={() => set({ portrait: true })}>
                    {t("survey.portrait")}
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                  <Field label={t("survey.frontlap")} unit="%" value={s.frontlap} digits={0} onCommit={(x) => set({ frontlap: clamp(x, 0, 95) })} />
                  <Field label={t("survey.sidelap")} unit="%" value={s.sidelap} digits={0} onCommit={(x) => set({ sidelap: clamp(x, 0, 95) })} />
                </div>
              </>
            )}
          </Section>
        )}
        {(!s.useCamera || ground) && (
          <div className="grid grid-cols-2 gap-x-2 gap-y-1">
            <Field label={kind === "structure" ? t("survey.layerSpacing") : t("survey.laneSpacing")} dim="dist" value={s.laneSpacing} digits={1} onCommit={(x) => x > 0 && set({ laneSpacing: x })} />
            <Field label={t("survey.triggerDist")} dim="dist" value={s.triggerDist} digits={1} onCommit={(x) => x > 0 && set({ triggerDist: x })} />
          </div>
        )}

        {/* altitude and shape */}
        <div className="grid grid-cols-2 gap-x-2 gap-y-1">
          {kind !== "structure" && !ground && <Field label={t("survey.alt")} dim="alt" value={s.alt} digits={1} onCommit={(x) => x > 0 && set({ alt: x })} />}
          {kind !== "structure" && !ground && s.useCamera && (
            <Field label={t("survey.gsd")} unit="cm/px" value={st.geo?.gsd ?? 0} digits={2} onCommit={(x) => x > 0 && set({ alt: +altForGsd(s.camera, x).toFixed(1) })} />
          )}
          {kind === "grid" && (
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
          {kind === "corridor" && <Field label={t("survey.width")} dim="dist" value={s.width} digits={1} onCommit={(x) => x > 0 && set({ width: x })} />}
          {kind === "structure" && (
            <>
              <Field label={t("survey.radius")} dim="dist" value={shape.radius} digits={1} onCommit={(x) => x > 0 && useSurvey.getState().set({ shape: { ...shape, radius: x } })} />
              <Field label={t("survey.standoff")} dim="dist" value={s.standoff} digits={1} onCommit={(x) => x > 0 && set({ standoff: x })} />
              <Field label={t("survey.bottomAlt")} dim="alt" value={s.bottomAlt} digits={1} onCommit={(x) => x > 0 && set({ bottomAlt: x })} />
              <Field label={t("survey.topAlt")} dim="alt" value={s.topAlt} digits={1} onCommit={(x) => x > 0 && set({ topAlt: x })} />
            </>
          )}
          {kind !== "structure" && <Field label={t("survey.turnaround")} dim="dist" value={s.turnaround} digits={0} onCommit={(x) => x >= 0 && set({ turnaround: x })} />}
          <Field label={t("survey.speed")} dim="speed" value={s.speed} digits={1} onCommit={(x) => x > 0 && set({ speed: x })} />
          {frames.length > 1 && (
            <label className="flex flex-col gap-0.5">
              <span className="text-dim">{t("survey.frame")}</span>
              <select className="input h-6 px-1 text-xs" value={frames.includes(s.frame) ? s.frame : 3} onChange={(e) => set({ frame: Number(e.target.value) })}>
                {frames.map((f) => (
                  <option key={f} value={f}>
                    {t(f === 10 ? "plan.frame.terrain" : "plan.frame.relative")}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {/* options */}
        <div className="flex flex-col gap-1">
          {kind === "grid" && <Check label={t("survey.crosshatch")} value={s.crosshatch} onChange={(x) => set({ crosshatch: x })} />}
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
        </div>

        {/* stats */}
        <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 rounded-md bg-bg/60 border border-line px-2 py-1.5 num">
          <Stat label={t("survey.stats.area")} value={fmtArea(st.area)} />
          <Stat label={t("survey.stats.time")} value={fmtDuration(st.time)} />
          <Stat label={t("survey.stats.distance")} value={fmtDist(st.distance)} />
          <Stat label={t("survey.stats.photos")} value={s.trigger ? String(st.photos) : "—"} />
          {kind === "structure" ? <Stat label={t("survey.stats.layers")} value={String(st.layers)} /> : <Stat label={t("survey.stats.lanes")} value={String(st.lanes)} />}
          <Stat label={t("survey.stats.speed")} value={`${toDisplay("speed", st.speed).toFixed(1)} ${unitOf("speed")}`} warn={st.speed < s.speed - 0.05} title={st.speed < s.speed - 0.05 ? t("survey.stats.slowed") : undefined} />
          <Stat label={kind === "structure" ? t("survey.stats.layerSpacing") : t("survey.stats.spacing")} value={fmtDist(st.laneSpacing)} />
          <Stat label={t("survey.stats.trigger")} value={fmtDist(st.triggerDist)} />
          {st.geo && <Stat label={t("survey.stats.gsd")} value={`${st.geo.gsd.toFixed(2)} cm/px`} />}
          {st.geo && <Stat label={t("survey.stats.footprint")} value={`${st.geo.across.toFixed(0)}×${st.geo.along.toFixed(0)} m`} />}
        </div>
        {plan.passes.length === 0 && <p className="text-warn">{t("survey.empty")}</p>}

        <div className="flex gap-1.5">
          <button className="btn btn-primary h-7 px-3 flex-1" disabled={!v || plan.passes.length === 0} onClick={insert}>
            {updating ? t("survey.update") : t("survey.insert")}
          </button>
          <button className="btn h-7 px-3" onClick={cancelSurvey}>
            {block ? t("survey.done") : t("common.cancel")}
          </button>
        </div>
        <p className="text-dim leading-snug">{t(`survey.mapHelp.${kind}`)}</p>
      </div>
    </div>
  );
}

function Section({ title, icon, children }: { title: string; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1 text-[10.5px] uppercase tracking-wide text-dim">
        {icon}
        {title}
      </div>
      {children}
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

/** A number box that commits on Enter or blur, in the user's units when `dim` is set (the value stays SI). */
export function NumBox({ value: si, onCommit, digits, dim }: { value: number; onCommit: (v: number) => void; digits: number; dim?: Dim }) {
  const value = dim ? toDisplay(dim, si) : si;
  const shown = String(+value.toFixed(digits));
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  return (
    <input
      className="input h-6 px-1 num text-end text-xs w-full min-w-0"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={() => {
        const n = Number(text);
        if (text.trim() === "" || !isFinite(n)) setText(shown);
        else if (String(n) !== shown) onCommit(dim ? fromDisplay(dim, n) : n);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") {
          setText(shown);
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

/** Area in m² / ha / km², or ft² / acres in imperial. */
function fmtArea(m2: number): string {
  if (unitOf("dist") === "ft") {
    const ft2 = m2 * 10.7639;
    return ft2 >= 43560 ? `${(ft2 / 43560).toFixed(1)} ac` : `${Math.round(ft2)} ft²`;
  }
  if (m2 >= 1e6) return `${(m2 / 1e6).toFixed(2)} km²`;
  if (m2 >= 1e4) return `${(m2 / 1e4).toFixed(1)} ha`;
  return `${Math.round(m2)} m²`;
}
