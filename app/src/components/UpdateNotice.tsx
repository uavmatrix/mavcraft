// "New version available" notice: a small card at the bottom left, shown once
// per version after a check finds an update (at start and every few hours).
// Never a modal, hidden while the vehicle is armed, and dismissed for good
// per version with the X. "Details" opens the App drawer, where the user
// chooses to download.
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { useObstacle } from "../lib/obstacles";
import { Sparkles, X } from "lucide-react";
import { useApp, useVehicle } from "../lib/store";
import { dismissUpdateNotice, useUpdates } from "../lib/updates";

export function UpdateNotice() {
  const { t } = useTranslation();
  const showDrawer = useApp((s) => s.showDrawer);
  const armed = useVehicle((v) => v.armed, false);
  const phase = useUpdates((s) => s.phase);
  const version = useUpdates((s) => s.info?.version);
  const dismissed = useUpdates((s) => s.noticeDismissed);
  // The telemetry strip and legend share this corner and step above it.
  const box = useRef<HTMLDivElement>(null);
  useObstacle("updateNotice", box);
  if (phase !== "available" || !version || dismissed === version || armed) return null;
  return (
    <div ref={box} className="fixed left-[calc(60px+var(--rail-w))] bottom-3 z-[1400] flex items-center gap-2 panel pl-2.5 pr-1 py-1 text-[12px] shadow-xl">
      <Sparkles size={13} className="text-primary shrink-0" />
      <span>{t("updates.notice", { version })}</span>
      <button
        className="btn h-6 text-[11.5px]"
        onClick={() => {
          dismissUpdateNotice();
          showDrawer("app");
        }}
      >
        {t("updates.noticeOpen")}
      </button>
      <button className="btn btn-ghost h-6 w-6 p-0" title={t("common.close")} onClick={dismissUpdateNotice}>
        <X size={12} />
      </button>
    </div>
  );
}
