// The proximity warning: the most urgent ADS-B target, over the Fly view.
import { useTranslation } from "react-i18next";
import { TriangleAlert } from "lucide-react";
import { fmtDistance } from "../lib/geo";
import { useApp } from "../lib/store";
import { fmtRelAlt, targetName } from "../lib/traffic";

export function TrafficBanner() {
  const { t } = useTranslation();
  const th = useApp((s) => s.trafficThreat);
  if (!th) return null;
  const warning = th.threat === "warning";
  return (
    <div
      role="alert"
      className={`absolute left-1/2 -translate-x-1/2 top-2 z-[650] flex items-center gap-2 h-7 px-3 rounded-full shadow-[0_6px_20px_rgba(0,0,0,.45)] text-[12px] font-semibold whitespace-nowrap pointer-events-none ${
        warning ? "bg-bad text-white animate-pulse" : "bg-warn text-black"
      }`}
    >
      <TriangleAlert size={14} strokeWidth={2.2} />
      <span className="uppercase tracking-wider text-[11px]">{t(warning ? "adsb.banner.warning" : "adsb.banner.advisory")}</span>
      <span>{targetName(th)}</span>
      <span className="num font-medium">{th.dist === null ? "—" : fmtDistance(th.dist)}</span>
      <span className="num font-medium">{fmtRelAlt(th.dalt)}</span>
      {th.tcpa !== null && th.tcpa < 120 && <span className="num font-medium opacity-80">{t("adsb.cpaIn", { s: Math.round(th.tcpa) })}</span>}
    </div>
  );
}
