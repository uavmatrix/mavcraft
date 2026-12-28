import { useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpFromDot, ChevronDown, Home, MapPin, Package, PlaneLanding, Plus, ArrowDownToDot } from "lucide-react";
import { CMD } from "../../lib/mission";
import { drawSurvey } from "../../lib/planDraw";
import type { SurveyKind } from "../../lib/survey";
import { KIND_ICON, useSurveyKinds } from "../SurveyPanel";
import { useLandingAction } from "../LandingPanel";
import { useDeliveryAction } from "../DeliveryPanel";
import { MenuRow } from "./OverflowRow";
import { isPhone } from "../../lib/platform";
import { PlanPopDown, popLeft, popStyle } from "../../lib/planPop";

/** Under the bar over the map; above the toolbar under it, on the screen itself, where the toolbar can't cut it. */
const place = (r: DOMRect, down: boolean) => (down ? { maxHeight: popStyle(true, r).maxHeight } : { ...popStyle(false, r), left: popLeft(r, 270), maxHeight: Math.max(80, r.top - 12) });

/**
 * One "+ Add" button for everything that adds to the mission: the single items (takeoff,
 * waypoint, land, return) and the patterns (survey, landing, delivery). It keeps the Plan
 * toolbar short enough that the row tools after it are never pushed off.
 */
export function AddMenu({ inav, onTakeoff, onCommand }: { inav: boolean; onTakeoff: () => void; onCommand: (cmd: number) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const down = useContext(PlanPopDown);
  const ref = useRef<HTMLDivElement>(null);
  const { v, kinds } = useSurveyKinds();
  const landing = useLandingAction();
  const delivery = useDeliveryAction();
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    // On the way down, so that a swipe of the toolbar closes it too.
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);
  // A pattern card being open shows on the button, as the old separate buttons did.
  const busy = landing.open || delivery.open;
  return (
    <div ref={ref} className="relative shrink-0">
      <button className={`btn btn-ghost h-6 px-1.5 ${open || busy ? "text-primary" : ""}`} onClick={() => setOpen(!open)} title={t("plan.addTitle")} aria-expanded={open} data-testid="plan-add">
        <Plus size={13} />
        {!isPhone && t("plan.add")}
        <ChevronDown size={11} />
      </button>
      {open && (
        <div
          className={`${down ? "absolute top-full mt-1 end-0" : "fixed"} z-50 w-[270px] overflow-y-auto rounded-md border border-line bg-panel shadow-xl py-1 text-xs`}
          // Never taller than the room it has, however high the mission dock is dragged.
          style={ref.current ? place(ref.current.getBoundingClientRect(), down) : undefined}
          onClick={(e) => (e.target as HTMLElement).closest("[data-menu-close]") && setOpen(false)}
        >
          {/* INAV missions have no takeoff item: the pilot takes off and switches to WP mode. */}
          {!inav && <MenuRow icon={<ArrowUpFromDot size={14} />} label={t("plan.cmd.takeoff")} onClick={onTakeoff} testid="plan-add-takeoff" />}
          <MenuRow icon={<MapPin size={14} />} label={t("plan.cmd.waypoint")} onClick={() => onCommand(CMD.NAV_WAYPOINT)} testid="plan-add-waypoint" />
          <MenuRow icon={<ArrowDownToDot size={14} />} label={t("plan.cmd.land")} onClick={() => onCommand(CMD.NAV_LAND)} testid="plan-add-land" />
          <MenuRow icon={<Home size={14} />} label={t("plan.cmd.rtl")} onClick={() => onCommand(CMD.NAV_RETURN_TO_LAUNCH)} testid="plan-add-rtl" />
          <div className="h-px bg-line my-1" />
          <div className="px-2.5 pt-0.5 pb-0.5 text-dim">{t("survey.button")}</div>
          {(["grid", "corridor", "structure"] as SurveyKind[]).map((k) => {
            const Icon = KIND_ICON[k];
            const ok = kinds.includes(k);
            return (
              <MenuRow
                key={k}
                icon={<Icon size={14} />}
                label={t(`survey.kind.${k}`)}
                hint={ok ? t(`survey.kindHelp.${k}`) : v ? t("survey.needsHover") : t("survey.noVehicle")}
                disabled={!ok}
                onClick={() => drawSurvey(k)}
                testid={`plan-add-survey-${k}`}
              />
            );
          })}
          <div className="h-px bg-line my-1" />
          <MenuRow
            icon={<PlaneLanding size={14} />}
            label={t("landing.button")}
            hint={landing.ok ? t("landing.buttonTitle") : t("landing.planesOnly")}
            disabled={!landing.ok}
            active={landing.open}
            onClick={landing.toggle}
            testid="plan-landing"
          />
          <MenuRow
            icon={<Package size={14} />}
            label={t("delivery.button")}
            hint={delivery.ok ? t("delivery.buttonTitle") : t("delivery.copterOnly")}
            disabled={!delivery.ok}
            active={delivery.open}
            onClick={delivery.toggle}
            testid="plan-delivery"
          />
        </div>
      )}
    </div>
  );
}
