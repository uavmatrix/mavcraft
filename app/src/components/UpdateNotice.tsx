// "New version available": a small centred dialog shown once per launch when
// a check finds an update. It waits for the beta notice to close, is never
// shown while a vehicle is armed (it waits until disarmed), and "Do not show
// again" hides it for that version only, so a newer version shows it again.
// "Update now" downloads, installs and restarts, with progress shown here; it
// is disabled while a vehicle is armed (the core refuses then too).
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Sparkles } from "lucide-react";
import { betaNoticePending, useBeta, useBetaClosed } from "../lib/betaNotice";
import { useApp, useVehicle } from "../lib/store";
import { dismissUpdateNotice, downloadUpdate, installUpdateNow, useUpdates } from "../lib/updates";
import { isMobile } from "../lib/platform";

export function UpdateNotice() {
  const { t } = useTranslation();
  const showDrawer = useApp((s) => s.showDrawer);
  const armed = useVehicle((v) => v.armed, false);
  const phase = useUpdates((s) => s.phase);
  const info = useUpdates((s) => s.info);
  const dismissed = useUpdates((s) => s.noticeDismissed);
  const progress = useUpdates((s) => s.progress);
  const error = useUpdates((s) => s.error);
  const betaWaiting = betaNoticePending(
    useBeta((s) => s.hide),
    useBetaClosed((s) => s.closed),
  );
  const [closed, setClosed] = useState(false);
  const [dontShow, setDontShow] = useState(false);
  // Once open it stays open while updating, also if the vehicle arms meanwhile.
  const [opened, setOpened] = useState(false);
  const busy = phase === "downloading" || phase === "installing";

  const ready = !closed && !betaWaiting && !!info && dismissed !== info.version;
  const offer = phase === "available" || phase === "ready";
  const visible = ready && (opened ? phase !== "idle" : !armed && offer);
  useEffect(() => {
    if (visible) setOpened(true);
  }, [visible]);
  if (!visible || !info) return null;

  const updateNow = async () => {
    if (isMobile) {
      // The APK downloads in the browser; Android then offers to install it.
      await downloadUpdate();
      if (!useUpdates.getState().error) close(false);
      return;
    }
    if (useUpdates.getState().phase === "available") await downloadUpdate();
    // On success the app restarts; on failure the error shows below.
    if (useUpdates.getState().phase === "ready") await installUpdateNow();
  };

  const close = (openSettings: boolean) => {
    if (dontShow) dismissUpdateNotice();
    setClosed(true);
    if (openSettings) showDrawer("app");
  };

  return (
    <div className="fixed inset-0 z-2900 bg-black/45 grid place-items-center p-4" onKeyDown={(e) => e.key === "Escape" && !busy && close(false)}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-title"
        aria-describedby="update-body"
        className="panel bg-panel shadow-2xl w-full max-w-[440px]"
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
            <p className="text-[12px] text-dim mt-1.5">{t(isMobile ? "updateDialog.mobileHint" : "updateDialog.hint")}</p>
            {busy && (
              <div className="mt-2.5">
                <div className="text-[11.5px] text-muted">
                  {phase === "installing"
                    ? t("updateDialog.installing")
                    : progress === null
                      ? t("updateDialog.downloading")
                      : t("updateDialog.downloadingPct", { pct: Math.round(progress * 100) })}
                </div>
                <div className="h-1 mt-1 rounded-full bg-raised overflow-hidden">
                  <div
                    className={`h-full bg-primary transition-[width] ${progress === null || phase === "installing" ? "w-full animate-pulse" : ""}`}
                    style={progress !== null && phase !== "installing" ? { width: `${Math.round(progress * 100)}%` } : undefined}
                  />
                </div>
              </div>
            )}
            {error && !busy && <p className="text-[12px] text-bad mt-2">{error}</p>}
            {armed && !busy && <p className="text-[12px] text-warn mt-2">{t("updateDialog.armed")}</p>}
          </div>
        </div>
        <div className="px-4 pb-3.5 space-y-2.5">
          <label className="flex items-center gap-2 text-[12px] text-muted cursor-pointer select-none">
            <input type="checkbox" checked={dontShow} disabled={busy} onChange={(e) => setDontShow(e.target.checked)} />
            {t("updateDialog.dontShow")}
          </label>
          <div className="flex justify-end gap-1.5">
            <button className="btn" disabled={busy} onClick={() => close(false)}>
              {t("updateDialog.close")}
            </button>
            <button className="btn" disabled={busy} onClick={() => close(true)}>
              {t("updateDialog.open")}
            </button>
            <button
              autoFocus
              className="btn btn-primary"
              disabled={busy || armed}
              title={armed ? t("updateDialog.armed") : undefined}
              onClick={() => void updateNow()}
            >
              {t(isMobile ? "updateDialog.download" : "updateDialog.updateNow")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
