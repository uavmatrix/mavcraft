// The Plan map's tools, in the List layout: what a click on the map draws.
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Flag, MapPin, PlaneLanding, ShieldCheck, type LucideIcon } from "lucide-react";
import { KIND_ICON, useSurveyKinds } from "../SurveyPanel";
import { useLandingAction } from "../LandingPanel";
import { cancelSurvey, useSurvey } from "../../lib/surveyState";
import { cancelDraw, useDraw } from "../../lib/mapDraw";
import { drawSurvey } from "../../lib/planDraw";
import { cancelDelivery, useDelivery } from "../../lib/deliveryState";
import { useGeo, type PlanLayer } from "../../lib/geofence";
import type { SurveyKind } from "../../lib/survey";

/** Room the tools take at the map's start edge, px (--plan-tools-w): other cards on the map stay clear of it. */
export const PLAN_TOOLS_W = 84;

/** The same room for what is laid out left to right although the language runs right to left: at the end edge (--plan-tools-end). */
export const toolsAtTheRight = { "--plan-tools-w": "0px", "--plan-tools-end": `${PLAN_TOOLS_W}px` } as CSSProperties;

export function PlanTools() {
  const { t } = useTranslation();
  const layer = useGeo((g) => g.layer);
  const fenceDirty = useGeo((g) => g.fenceDirty);
  const rallyDirty = useGeo((g) => g.rallyDirty);
  const drawn = useDraw((d) => d.job?.tool ?? null);
  const shape = useSurvey((s) => s.shape?.kind ?? null);
  // Out from the first click on, while it is still being drawn.
  const kind = drawn === "grid" || drawn === "corridor" || drawn === "structure" ? drawn : shape;
  const { v, kinds } = useSurveyKinds();
  const landing = useLandingAction();
  const delivering = useDelivery((d) => d.delivery !== null);
  const mission = layer === "mission";
  const to = (l: PlanLayer) => useGeo.getState().set({ layer: l, sel: null });
  /** Back to placing waypoints. */
  const waypoints = () => {
    to("mission");
    cancelDraw();
    if (kind) cancelSurvey();
    if (landing.open) landing.toggle();
    if (delivering) cancelDelivery();
  };
  const survey = (k: SurveyKind) => {
    if (!mission || kind !== k) return drawSurvey(k);
    cancelDraw();
    cancelSurvey();
  };
  const land = () => {
    if (!mission) to("mission");
    if (mission || !landing.open) landing.toggle();
  };
  return (
    <div
      className="absolute start-3 top-3 z-500 w-[72px] p-1 rounded-xl border border-line bg-panel/95 shadow-xl flex flex-col gap-0.5 max-h-[calc(100%-24px)] overflow-y-auto [scrollbar-width:none]"
      role="toolbar"
      aria-orientation="vertical"
      data-testid="plan-palette"
    >
      <Tool icon={MapPin} label={t("planList.tools.waypoint")} title={t("planList.tools.waypointHint")} on={mission && !kind && !landing.open && !drawn && !delivering} onClick={waypoints} id="waypoint" />
      {(["grid", "corridor", "structure"] as SurveyKind[]).map((k) => {
        const ok = kinds.includes(k);
        return (
          <Tool
            key={k}
            icon={KIND_ICON[k]}
            label={t(`planList.tools.${k === "grid" ? "survey" : k}`)}
            title={ok ? t(`survey.kindHelp.${k}`) : v ? t("survey.needsHover") : t("survey.noVehicle")}
            on={mission && kind === k}
            disabled={!ok}
            onClick={() => survey(k)}
            id={k}
          />
        );
      })}
      <Tool icon={PlaneLanding} label={t("planList.tools.landing")} title={landing.ok ? t("landing.buttonTitle") : t("landing.planesOnly")} on={mission && landing.open} disabled={!landing.ok} onClick={land} id="landing" />
      <span className="h-px bg-line mx-2 my-0.5 shrink-0" />
      <Tool icon={ShieldCheck} label={t("planList.tools.fence")} title={t("geofence.layerHint.fence")} on={layer === "fence"} dot={fenceDirty} onClick={() => to(layer === "fence" ? "mission" : "fence")} id="fence" />
      <Tool icon={Flag} label={t("planList.tools.rally")} title={t("geofence.layerHint.rally")} on={layer === "rally"} dot={rallyDirty} onClick={() => to(layer === "rally" ? "mission" : "rally")} id="rally" />
    </div>
  );
}

function Tool({ icon: Icon, label, title, on, disabled, dot, onClick, id }: { icon: LucideIcon; label: string; title: string; on: boolean; disabled?: boolean; dot?: boolean; onClick: () => void; id: string }) {
  return (
    <button
      className={`relative shrink-0 rounded-lg px-0.5 pt-2 pb-1.5 flex flex-col items-center gap-1 text-[11px] leading-tight transition-colors [@media(max-height:800px)]:pt-1 [@media(max-height:800px)]:pb-0.5 [@media(max-height:800px)]:gap-0.5 disabled:opacity-35 ${on ? "bg-fg/14 text-fg font-medium" : "text-muted enabled:hover:text-fg enabled:hover:bg-fg/6"}`}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-pressed={on}
      data-tool={id}
    >
      <Icon size={18} strokeWidth={1.8} />
      <span className="max-w-full truncate">{label}</span>
      {dot && <i className="absolute top-1.5 end-3.5 w-1.5 h-1.5 rounded-full bg-warn" />}
    </button>
  );
}
