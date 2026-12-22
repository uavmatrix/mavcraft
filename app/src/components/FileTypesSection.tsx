// "Open files" section of the App drawer: which files open in the app from
// Explorer/Finder, and how to make it the default app for logs. Windows does
// not let an app make itself the default, so the button opens Settings ›
// Default apps on this app's page (the installer registers it there).
import { useTranslation } from "react-i18next";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { isMobile } from "../lib/platform";
import branding from "../branding.json";
import { Row, SectionTitle } from "./ParamControls";

type Os = "windows" | "mac" | "linux";

export function desktopOs(ua: string): Os {
  if (/Windows/i.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return "mac";
  return "linux";
}

export function FileTypesSection() {
  const { t } = useTranslation();
  if (isMobile) return null;
  const os = desktopOs(navigator.userAgent);
  const name = branding.shortName;
  return (
    <div id="file-types">
      <SectionTitle doc="fileTypes">{t("fileTypes.title")}</SectionTitle>
      <p className="px-3 py-1.5 text-xs text-muted leading-relaxed">{t("fileTypes.what")}</p>
      {os === "windows" ? (
        <Row label={t("fileTypes.makeDefault")} help={t("fileTypes.windowsHelp", { name })}>
          <button className="btn h-7 px-2 text-xs" onClick={() => void run(core.openDefaultAppsSettings())}>
            {t("fileTypes.choose")}
          </button>
        </Row>
      ) : (
        <p className="px-3 pb-2 text-[10.5px] text-dim leading-relaxed">{t(os === "mac" ? "fileTypes.macHelp" : "fileTypes.linuxHelp", { name })}</p>
      )}
    </div>
  );
}
