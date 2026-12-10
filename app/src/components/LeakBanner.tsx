// ArduSub leak alarm over the Fly view (mock C): a red banner from the first
// "Leak Detected" until the probe has been dry for a while, with Surface now
// as the first action and a mute for the repeating tone.
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpToLine, Droplet, VolumeX } from "lucide-react";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { guard } from "../lib/safety";
import { useApp } from "../lib/store";
import { useBlocker } from "../lib/placement";
import { fmtClock, leakMuted, muteLeak, subOf, useLeak } from "../lib/sub";

export function LeakBanner() {
  const { t } = useTranslation();
  const leak = useApp((s) => !!subOf(s.t)?.leak);
  const ageS = useApp((s) => Math.floor((subOf(s.t)?.leak_age_ms ?? 0) / 1000));
  const armed = useApp((s) => !!s.t?.armed);
  const surfacing = useApp((s) => s.t?.mode === "SURFACE");
  const muted = useLeak((l) => l.mutedSince);
  const box = useRef<HTMLDivElement>(null);
  // Only the joystick steps around it, like the traffic warning.
  useBlocker("leakBanner", box, { transient: true });
  if (!leak) return null;
  const s = subOf(useApp.getState().t)!;
  return (
    <div ref={box} className="absolute start-1/2 -translate-x-1/2 top-12 z-660 pointer-events-auto">
      <div role="alert" data-leak-banner className="flex items-center gap-3 h-11 ps-3.5 pe-2 rounded-lg bg-[#c62828] text-white shadow-[0_8px_28px_rgba(0,0,0,.5)] text-[13px] whitespace-nowrap">
        <Droplet size={17} strokeWidth={2.2} className={muted === null ? "animate-pulse" : ""} />
        <span className="font-bold tracking-wide uppercase">{t("sub.leakBanner")}</span>
        <span className="opacity-90">
          {t("sub.leakAgo", { t: fmtClock(ageS) })}
          {armed && !surfacing && <> · {t("sub.motorsRunning")}</>}
          {surfacing && <> · {t("sub.surfacing")}</>}
        </span>
        {!surfacing && (
          <button className="h-7 px-3 rounded-md bg-white text-[#c62828] font-semibold flex items-center gap-1.5 hover:bg-white/90" onClick={() => void guard({ kind: "mode", mode: "SURFACE" }, () => run(core.setMode("SURFACE")))}>
            <ArrowUpToLine size={14} />
            {t("sub.surfaceNow")}
          </button>
        )}
        {!leakMuted(s, muted) && (
          <button className="h-7 px-2.5 rounded-md bg-black/25 hover:bg-black/35 font-semibold flex items-center gap-1.5" onClick={() => muteLeak(s)}>
            <VolumeX size={13} />
            {t("sub.mute")}
          </button>
        )}
      </div>
    </div>
  );
}
