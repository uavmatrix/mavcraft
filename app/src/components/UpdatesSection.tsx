// "Updates" section of the App drawer: settings, status, and the only place
// an update is downloaded or installed, always on the user's request.
import { useTranslation } from "react-i18next";
import { ResetLink } from "./ResetSection";
import { useApp } from "../lib/store";
import { useLogs } from "../lib/logs";
import { checkForUpdate, downloadUpdate, installUpdateNow, setUpdateChannel, useUpdates } from "../lib/updates";
import { Row, SectionTitle } from "./ParamControls";
import { isMobile } from "../lib/platform";
import { isolate } from "../lib/bidi";
import { locale } from "../lib/locale";

export function UpdatesSection() {
  const { t } = useTranslation();
  const settings = useApp((s) => s.settings);
  const setSettings = useApp((s) => s.setSettings);
  // Same rule as the core: a replayed log showing an armed vehicle doesn't block updates.
  const replaying = useLogs((s) => !!s.replay);
  const armed = useApp((s) => s.connected && !!s.t?.armed) && !replaying;
  const u = useUpdates();

  return (
    <div id="updates">
      <SectionTitle doc="updates">{t("updates.title")}</SectionTitle>
      {!u.supported ? (
        <p className="px-3 py-1.5 text-xs text-muted">{t("updates.unsupported")}</p>
      ) : (
        <>
          <Row label={t("updates.auto")} help={t("updates.autoHelp")}>
            <div className="seg">
              <button data-on={settings.updateCheck} onClick={() => setSettings({ updateCheck: true })}>
                {t("common.on")}
              </button>
              <button data-on={!settings.updateCheck} onClick={() => setSettings({ updateCheck: false })}>
                {t("common.off")}
              </button>
            </div>
          </Row>
          <Row label={t("updates.channel")}>
            <div className="seg">
              {(["stable", "beta"] as const).map((c) => (
                <button key={c} data-on={settings.updateChannel === c} onClick={() => setUpdateChannel(c)}>
                  {t(`updates.channels.${c}`)}
                </button>
              ))}
            </div>
          </Row>
          <ResetLink
            changed={!settings.updateCheck || settings.updateChannel !== "stable"}
            onReset={() => {
              const { updateCheck, updateChannel } = settings;
              setSettings({ updateCheck: true });
              void setUpdateChannel("stable");
              return () => {
                setSettings({ updateCheck });
                void setUpdateChannel(updateChannel);
              };
            }}
          />
          <div className="px-3 py-2 flex flex-col gap-2 text-xs">
            <Status />
            {u.info && u.info.notes && (u.phase === "available" || u.phase === "downloading" || u.phase === "ready") && (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-sans text-[11px] text-muted bg-raised/50 rounded-md px-2 py-1.5">
                {u.info.notes}
              </pre>
            )}
            {isMobile && u.phase === "available" && <p className="text-dim">{t("updates.mobileDownload")}</p>}
            {u.error && <p className="text-bad">{u.error}</p>}
            <div className="flex gap-1.5">
              {(u.phase === "idle" || u.phase === "error" || u.phase === "checking" || u.phase === "available") && (
                <button className="btn h-6" disabled={u.phase === "checking"} onClick={() => checkForUpdate(true)}>
                  {t(u.phase === "checking" ? "updates.checking" : "updates.checkNow")}
                </button>
              )}
              {u.phase === "available" && (
                <button className="btn btn-primary h-6" onClick={downloadUpdate}>
                  {t("updates.download")}
                </button>
              )}
              {(u.phase === "ready" || u.phase === "installing") && (
                <button
                  className="btn h-6"
                  disabled={armed || u.phase === "installing"}
                  title={armed ? t("updates.armed") : undefined}
                  onClick={installUpdateNow}
                >
                  {t("updates.restartNow")}
                </button>
              )}
            </div>
            {armed && (u.phase === "ready" || u.phase === "installing") && <p className="text-dim">{t("updates.armed")}</p>}
          </div>
        </>
      )}
    </div>
  );
}

function Status() {
  const { t } = useTranslation();
  const u = useUpdates();
  const version = useApp((s) => s.version?.version);
  switch (u.phase) {
    case "available":
      return <p>{t("updates.available", { version: u.info?.version })}</p>;
    case "downloading":
      return (
        <p>
          {t("updates.downloading", { version: u.info?.version })}
          {u.progress != null && isolate(` ${Math.round(u.progress * 100)} %`)}
        </p>
      );
    case "ready":
    case "installing":
      return <p>{t("updates.ready", { version: u.info?.version })}</p>;
    default:
      return (
        <p className="text-muted">
          {u.checkedAt
            ? t("updates.upToDate", { version, time: new Date(u.checkedAt).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" }) })
            : t("updates.current", { version })}
        </p>
      );
  }
}
