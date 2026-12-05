// "New version available": a small centred dialog shown once per launch when
// a check finds an update. It waits for the beta notice to close, is never
// shown while a vehicle is armed (it waits until disarmed), and "Do not show
// again" hides it for that version only, so a newer version shows it again.
// Updating itself happens in the App drawer (App settings).
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Sparkles } from "lucide-react";
import { betaNoticePending, useBeta, useBetaClosed } from "../lib/betaNotice";
import { useApp, useVehicle } from "../lib/store";
import { dismissUpdateNotice, useUpdates } from "../lib/updates";

export function UpdateNotice() {
  const { t } = useTranslation();
  const showDrawer = useApp((s) => s.showDrawer);
  const armed = useVehicle((v) => v.armed, false);
  const phase = useUpdates((s) => s.phase);
  const info = useUpdates((s) => s.info);
  const dismissed = useUpdates((s) => s.noticeDismissed);
  const betaWaiting = betaNoticePending(
    useBeta((s) => s.hide),
    useBetaClosed((s) => s.closed),
  );
  const [closed, setClosed] = useState(false);
  const [dontShow, setDontShow] = useState(false);

  if (closed || armed || betaWaiting || phase !== "available" || !info || dismissed === info.version) return null;

  const close = (openSettings: boolean) => {
    if (dontShow) dismissUpdateNotice();
    setClosed(true);
    if (openSettings) showDrawer("app");
  };

  return (
    <div className="fixed inset-0 z-[2900] bg-black/45 grid place-items-center p-4" onKeyDown={(e) => e.key === "Escape" && close(false)}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-title"
        aria-describedby="update-body"
        className="panel bg-panel shadow-2xl w-full max-w-[400px]"
      >
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-3">
          <Sparkles size={16} className="mt-0.5 shrink-0 text-primary" aria-hidden />
          <div className="min-w-0">
            <div id="update-title" className="text-[14px] font-semibold">
              {t("updateDialog.title")}
            </div>
            <p id="update-body" className="text-[12px] text-muted mt-1">
              {t("updateDialog.body", { version: info.version, current: info.current })}
            </p>
            <p className="text-[12px] text-dim mt-1.5">{t("updateDialog.hint")}</p>
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 px-4 pb-3.5">
          <label className="flex items-center gap-2 text-[12px] text-muted cursor-pointer select-none">
            <input type="checkbox" checked={dontShow} onChange={(e) => setDontShow(e.target.checked)} />
            {t("updateDialog.dontShow")}
          </label>
          <div className="flex gap-1.5">
            <button className="btn" onClick={() => close(false)}>
              {t("updateDialog.close")}
            </button>
            <button autoFocus className="btn btn-primary" onClick={() => close(true)}>
              {t("updateDialog.open")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
