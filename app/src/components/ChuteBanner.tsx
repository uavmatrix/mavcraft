// "Parachute released" over the Fly view, from the vehicle's own
// "Parachute: Released" text, until it is armed again or dismissed.
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { useApp } from "../lib/store";
import { useBlocker } from "../lib/placement";
import { fmtClock } from "../lib/sub";
import { ParachuteArt } from "./ParachuteArt";

export function ChuteBanner() {
  const { t } = useTranslation();
  const released = useApp((s) => !!s.t?.chute?.released);
  const since = useApp((s) => s.t?.chute?.released_ms ?? 0);
  const ageS = useApp((s) => Math.floor((s.t?.chute?.released_age_ms ?? 0) / 1000));
  const [dismissed, setDismissed] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useBlocker("chuteBanner", box, { transient: true });
  if (!released || dismissed === since) return null;
  return (
    <div ref={box} className="absolute start-1/2 -translate-x-1/2 top-12 z-660 pointer-events-auto">
      <div role="alert" data-chute-banner className="flex items-center gap-3 h-11 ps-1.5 pe-2 rounded-lg bg-[#c62828] text-white shadow-[0_8px_28px_rgba(0,0,0,.5)] text-[13px] whitespace-nowrap">
        <span className="w-12 h-10 rounded-md bg-white/95 text-[#2b2b2b] flex items-center justify-center overflow-hidden">
          <ParachuteArt state="released" className="w-12 h-auto" />
        </span>
        <span className="font-bold tracking-wide uppercase">{t("hardware.chute.fly.banner")}</span>
        <span className="opacity-90">{t("hardware.chute.fly.ago", { t: fmtClock(ageS) })}</span>
        <button className="h-7 w-7 rounded-md bg-black/25 hover:bg-black/35 flex items-center justify-center" title={t("hardware.chute.fly.dismiss")} aria-label={t("hardware.chute.fly.dismiss")} onClick={() => setDismissed(since)}>
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
