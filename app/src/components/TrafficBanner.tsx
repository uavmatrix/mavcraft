// Over the Fly view: the proximity warning for the most urgent ADS-B target,
// and, while demo traffic runs, a badge saying so with a one-click stop.
import { useTranslation } from "react-i18next";
import { FlaskConical, TriangleAlert, X } from "lucide-react";
import { fmtDistance } from "../lib/geo";
import { useLayoutEffect, useRef, useState } from "react";
import { useApp } from "../lib/store";
import { isMobile } from "../lib/platform";
import { hudCornerH } from "../lib/hudLayout";
import { belowCards, blockersOf, usePlacement, useBlocker, type Rect } from "../lib/placement";
import { fmtRelAlt, targetName, toggleDemo } from "../lib/traffic";

const BANNER_TOP = 8;
/** From the right edge on phones and tablets. */
const BANNER_END = 10;

/** `hud`: where the HUD lies over the main video on a phone or tablet, null when it isn't there. */
export function TrafficBanner({ hud = null }: { hud?: Rect | null }) {
  const { t } = useTranslation();
  const th = useApp((s) => s.trafficThreat);
  const demo = useApp((s) => s.trafficDemo);
  // Only the joystick steps around it; cards don't move for a warning that comes and goes.
  const box = useRef<HTMLDivElement>(null);
  useBlocker("trafficBanner", box, { transient: true });
  // ...but it doesn't cover them either: it sits below any card or banner in
  // its way at the top (the Flight controls row lives there by default; the
  // parachute and leak banners draw over it). On phones and tablets its place is the
  // upper right, over the flight buttons: lower down it would hide them. Where
  // the HUD reaches up there, it goes just under the link, the clock and the waypoint
  // in the HUD's corner, and beside the flight buttons like the HUD.
  const placed = usePlacement((s) => s.placed);
  usePlacement((s) => s.blockers); // re-place when a banner comes or goes
  const bounds = usePlacement((s) => s.bounds);
  const [top, setTop] = useState(BANNER_TOP);
  const [end, setEnd] = useState(BANNER_END);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const banners = blockersOf(usePlacement.getState(), "trafficBanner")
      .filter((b) => b.key === "chuteBanner" || b.key === "leakBanner")
      .map((b) => b.rect);
    const under = hud && hud.y < BANNER_TOP + el.offsetHeight ? hud : null;
    const next = belowCards([...(isMobile ? [] : Object.values(placed)), ...banners], bounds.w, bounds.h, el.offsetWidth, el.offsetHeight, under ? Math.round(under.y + hudCornerH(under.w, under.h)) : BANNER_TOP);
    if (next !== top) setTop(next);
    const nextEnd = under ? Math.max(BANNER_END, Math.round(bounds.w - under.x - under.w)) : BANNER_END;
    if (nextEnd !== end) setEnd(nextEnd);
  });
  if (!th && !demo) return null;
  const warning = th?.threat === "warning";
  return (
    <div ref={box} style={isMobile ? { top, right: end } : { top }} className={`absolute z-650 flex flex-col gap-1.5 pointer-events-none ${isMobile ? "items-end" : "left-1/2 -translate-x-1/2 items-center"}`}>
      {th && (
        <div
          role="alert"
          title={t(warning ? "adsb.banner.warning" : "adsb.banner.advisory")}
          className={`flex items-center gap-2 h-7 px-3 rounded-full shadow-[0_6px_20px_rgba(0,0,0,.45)] text-[12px] font-semibold whitespace-nowrap ${
            warning ? "bg-bad text-white animate-pulse" : "bg-warn text-black"
          }`}
        >
          <TriangleAlert size={14} strokeWidth={2.2} />
          {th.source === "demo" && <span className="px-1.5 rounded-sm bg-black/25 text-[10px] tracking-wider">{t("adsb.demo.badge")}</span>}
          {th.source === "internet" && (
            <span className="px-1.5 rounded-sm bg-black/25 text-[10px] tracking-wider" title={t("adsb.net.notice")}>
              {t("adsb.net.badge")}
            </span>
          )}
          {/* Phones and tablets have room for one short line beside the cards: the colour and the sign say the rest. */}
          {!isMobile && <span className="uppercase tracking-wider text-[11px]">{t(warning ? "adsb.banner.warning" : "adsb.banner.advisory")}</span>}
          <span>{targetName(th)}</span>
          <span className="num font-medium">{th.dist === null ? "—" : fmtDistance(th.dist)}</span>
          <span className="num font-medium">{fmtRelAlt(th.dalt)}</span>
          {!isMobile && th.tcpa !== null && th.tcpa < 120 && <span className="num font-medium opacity-80">{t("adsb.cpaIn", { s: Math.round(th.tcpa) })}</span>}
        </div>
      )}
      {demo && (
        <div className="pointer-events-auto flex items-center gap-2 h-6 ps-2.5 pe-1 rounded-full bg-[#7c3aed] text-white text-[11px] font-semibold shadow-[0_6px_20px_rgba(0,0,0,.45)]">
          <FlaskConical size={12} />
          <span className="tracking-wide">{t("adsb.demo.banner")}</span>
          <button className="h-4.5 px-1.5 rounded-full bg-white/20 hover:bg-white/30 flex items-center gap-1 text-[10.5px]" onClick={() => void toggleDemo()}>
            <X size={10} />
            {t("adsb.demo.stopShort")}
          </button>
        </div>
      )}
    </div>
  );
}

