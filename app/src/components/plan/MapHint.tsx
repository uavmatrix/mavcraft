// The bar over the Plan map that says what the next click on it does: placing
// waypoints (and what they get), each step of a drawing, or shaping what has
// just been drawn.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Flag, Info, MapPin, Package, PlaneLanding, ShieldCheck, Undo2, type LucideIcon } from "lucide-react";
import { polygonArea, useGeo } from "../../lib/geofence";
import { useDelivery } from "../../lib/deliveryState";
import { useLanding } from "../../lib/landingState";
import { cancelDraw, canFinish, drawPreview, finishDraw, undoDraw, useDraw, type DrawTool } from "../../lib/mapDraw";
import { ignoresAltitude } from "../../lib/mission";
import { defaultFrameFor, framesFor } from "../../lib/missionCommands";
import { usePreview } from "../../lib/missionPreview";
import { lineLength, roughTime, TOO_LONG_S } from "../../lib/survey";
import { useSurvey, useSurveyPrefs } from "../../lib/surveyState";
import { useApp } from "../../lib/store";
import { fmtDist, fmtNum, unitOf, useUnits } from "../../lib/units";
import { NumInput } from "../../views/PlanView";
import { fmtArea, KIND_ICON } from "../SurveyPanel";
import { historyKey } from "./PlanHistory";

const ICON: Record<DrawTool, LucideIcon> = {
  ...KIND_ICON,
  landing: PlaneLanding,
  delivery: Package,
  moreArea: KIND_ICON.grid,
  noFly: ShieldCheck,
  keepInArea: ShieldCheck,
  keepInCircle: ShieldCheck,
  keepOutArea: ShieldCheck,
  keepOutCircle: ShieldCheck,
};

const BAR = "pointer-events-auto max-w-full rounded-xl border border-line bg-panel/95 shadow-xl text-[13px] flex items-center gap-2.5 ps-3 pe-1.5 min-h-10 py-1";

export function MapHint() {
  const draw = useDraw((d) => d.job);
  const shape = useSurvey((s) => s.shape);
  const landing = useLanding((s) => s.pattern !== null);
  const delivery = useDelivery((s) => s.delivery !== null);
  const layer = useGeo((g) => g.layer);
  const zones = useGeo((g) => g.zones.length);
  const preview = usePreview((p) => p.open);
  const { t } = useTranslation();
  let bar = null;
  if (draw) bar = <DrawBar />;
  else if (preview) return null;
  else if (layer === "fence") bar = <Tip icon={ShieldCheck} text={t(zones ? "mapDraw.fence" : "mapDraw.fenceEmpty")} />;
  else if (layer === "rally") bar = <Tip icon={Flag} text={t("mapDraw.rally")} />;
  else if (shape) bar = <Tip icon={KIND_ICON[shape.kind]} text={t(shape.kind === "grid" && shape.holes?.length ? "survey.mapHelp.gridAreas" : `survey.mapHelp.${shape.kind}`)} />;
  else if (landing) bar = <Tip icon={PlaneLanding} text={t("landing.mapHelp")} />;
  else if (delivery) bar = <Tip icon={Package} text={t("delivery.mapHelp")} />;
  else bar = <WaypointBar />;
  // Between the tools and the cards at the other side, and never in the way of a click on the map beside it.
  const card = !draw && (shape || landing || delivery);
  return (
    <div className={`absolute top-3 start-[calc(var(--plan-tools-w,0px)+0.75rem)] z-590 flex justify-center pointer-events-none ${card ? "end-[332px]" : "end-3"}`} data-testid="map-hint">
      {bar}
    </div>
  );
}

function Tip({ icon: Icon, text }: { icon: LucideIcon; text: string }) {
  return (
    <div className={`${BAR} !pe-3.5`} role="status">
      <Icon size={16} className="text-muted shrink-0" />
      <span className="leading-snug max-w-[560px]">{text}</span>
    </div>
  );
}

/** A drawing under way: what to click now, how big it is so far, and the ways to end it. */
function DrawBar() {
  const { t } = useTranslation();
  // Not the mouse's place: only the size follows it.
  const job = useDraw((d) => d.job);
  const n = useDraw((d) => d.pts.length);
  const ready = useDraw(canFinish);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest?.("input, select, textarea")) return;
      const undo = e.key === "Backspace" || e.key === "Delete" || historyKey(e) === "undo";
      if (e.key !== "Escape" && e.key !== "Enter" && !undo) return;
      // Enter on a focused button presses it, as anywhere.
      if (e.key === "Enter" && (e.target as HTMLElement).closest?.("button")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (undo) undoDraw();
      else if (e.key === "Enter") finishDraw();
      else cancelDraw();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  if (!job) return null;
  const { tool, shape, color } = job;
  const step = shape === "area" ? (n === 0 ? "first" : n < 3 ? "next" : "last") : shape === "line" ? (n === 0 ? "first" : n < 2 ? "next" : "last") : shape === "circle" ? (n === 0 ? "first" : "last") : null;
  const text = step === null ? t(`mapDraw.${tool}`) : step === "first" ? t(`mapDraw.first.${tool}`) : t(`mapDraw.${shape}.${step}`);
  const Icon = ICON[tool];
  return (
    <div className={BAR} role="status" aria-live="polite" data-testid="draw-bar">
      <Icon size={16} style={{ color }} className="shrink-0" />
      <span className="leading-snug font-medium">{text}</span>
      <DrawSize />
      <span className="flex items-center gap-1 ms-1 shrink-0">
        {n > 0 && shape !== "circle" && (
          <button className="btn btn-ghost h-7 w-7 p-0" onClick={undoDraw} title={`${t("mapDraw.back")} (Backspace)`}>
            <Undo2 size={14} />
          </button>
        )}
        {(shape === "area" || shape === "line") && n > 0 && (
          <button className="btn btn-primary h-7 px-3" disabled={!ready} onClick={finishDraw} title="Enter" data-testid="draw-done">
            {t("mapDraw.done")}
          </button>
        )}
        <button className="btn btn-ghost h-7 px-2" onClick={() => cancelDraw()} title="Esc">
          {t("common.cancel")}
        </button>
      </span>
    </div>
  );
}

/** How big the drawing is with the mouse as its next point. */
function DrawSize() {
  const { t } = useTranslation();
  useUnits((u) => u.dist);
  const size = useDraw((d) => {
    const { line, circle } = drawPreview(d);
    if (circle) return `${fmtNum("dist", circle.r, 0)} ${unitOf("dist")}`;
    if (d.job?.shape === "area") return polygonArea(line) > 0 ? fmtArea(polygonArea(line)) : null;
    return line.length > 1 ? fmtDist(lineLength(line)) : null;
  });
  // An area nobody can fly: said now, before it is a mission of thousands of rows.
  const hours = useDraw((d) => {
    const tool = d.job?.tool;
    if (tool !== "grid" && tool !== "corridor") return 0;
    const s = roughTime(tool, drawPreview(d).line, useSurveyPrefs.getState());
    return s > TOO_LONG_S ? Math.round(s / 3600) : 0;
  });
  return (
    <>
      {size && <span className={`num text-[12.5px] whitespace-nowrap tabular-nums ${hours ? "text-warn" : "text-muted"}`}>{size}</span>}
      {hours > 0 && (
        <span className="text-warn text-[12.5px] leading-snug" data-testid="draw-too-big">
          {t("survey.tooBig", { h: hours })}
        </span>
      )}
    </>
  );
}

/** Placing waypoints: which one comes next, and what it gets. */
function WaypointBar() {
  const { t } = useTranslation();
  useUnits((u) => `${u.alt}${u.speed}`);
  const next = useApp((s) => Math.max(1, s.mission.length));
  const firmware = useApp((a) => a.t?.firmware);
  const surface = useApp((a) => ignoresAltitude(a.t?.firmware, a.t?.class));
  const { defaultWpAlt, defaultFrame, planSpeed } = useApp((s) => s.settings);
  const set = useApp((s) => s.setSettings);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);
  const frame = defaultFrameFor(defaultFrame, firmware);
  const frames = framesFor(firmware);
  const frameKey = frames.find((f) => f.id === frame)?.key;
  return (
    <div ref={ref} className={`${BAR} relative`}>
      <MapPin size={16} className="text-(--route) shrink-0" />
      <span className="truncate">{next > 1 ? t("mapDraw.waypoint", { n: next }) : t("mapDraw.waypointFirst")}</span>
      <button className="h-7 px-2.5 rounded-lg bg-fg/[0.07] hover:bg-fg/[0.12] text-[12.5px] text-muted hover:text-fg flex items-center gap-2 whitespace-nowrap shrink-0" onClick={() => setOpen(!open)} aria-expanded={open} title={t("mapDraw.newPoints")} data-testid="new-waypoints">
        {!surface && (
          <>
            <span className="num text-fg">
              {fmtNum("alt", defaultWpAlt, 0)} {unitOf("alt")}
            </span>
            {frameKey && <span className="max-md:hidden">{t(frameKey)}</span>}
          </>
        )}
        <span className="num text-fg">
          {fmtNum("speed", planSpeed, 0)} {unitOf("speed")}
        </span>
        <ChevronDown size={12} className={open ? "rotate-180" : ""} />
      </button>
      {open && (
        <div className="absolute top-full mt-1.5 end-0 w-[290px] rounded-xl border border-line bg-panel shadow-2xl p-3.5 text-xs flex flex-col gap-2.5 cursor-default" onDoubleClick={(e) => e.stopPropagation()}>
          <b className="text-[13px] font-semibold">{t("mapDraw.newPoints")}</b>
          {!surface && (
            <>
              <Setting label={t("plan.defaultAlt")}>
                <NumInput className="!h-7 w-20" dim="alt" digits={1} value={defaultWpAlt} onCommit={(v) => set({ defaultWpAlt: v })} />
                <span className="w-7 text-dim">{unitOf("alt")}</span>
              </Setting>
              <Setting label={t("mapDraw.measured")}>
                <select className="input h-7 px-1.5 text-xs w-[136px]" value={frame} onChange={(e) => set({ defaultFrame: Number(e.target.value) })}>
                  {frames.map((f) => (
                    <option key={f.id} value={f.id}>
                      {t(f.key)}
                    </option>
                  ))}
                </select>
              </Setting>
            </>
          )}
          <Setting label={t("plan.speed")}>
            <NumInput className="!h-7 w-20" dim="speed" digits={1} value={planSpeed} onCommit={(v) => v > 0 && set({ planSpeed: v })} />
            <span className="w-7 text-dim">{unitOf("speed")}</span>
          </Setting>
          <p className="text-dim leading-relaxed flex gap-1.5">
            <Info size={13} className="shrink-0 mt-px" /> {t("mapDraw.newPointsHelp")}
          </p>
        </div>
      )}
    </div>
  );
}

function Setting({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex items-center gap-2">
      <span className="flex-1 text-[13px]">{label}</span>
      {children}
    </label>
  );
}
