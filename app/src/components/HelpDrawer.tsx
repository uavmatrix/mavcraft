// Help: diagnostics (download for support, detailed logging), version and
// build, links, a button for the keyboard shortcuts dialog and the update check. Opened from the right-edge tabs or the ⌘K palette.
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, Bug, Globe, Keyboard, Mail, MessageSquare, ShieldCheck, Store } from "lucide-react";
import branding from "../branding.json";
import { helpLinks, openExternal } from "../lib/help";
import { useApp } from "../lib/store";
import { Row, SectionTitle } from "./ParamControls";
import { UpdatesSection } from "./UpdatesSection";
import { LicencesDialog } from "./LicencesDialog";
import { DiagnosticsSection } from "./DiagnosticsSection";

const ICONS = { docs: BookOpen, forum: MessageSquare, issues: Bug, store: Store, support: Mail, privacy: ShieldCheck } as const;

export function HelpDrawer() {
  const { t } = useTranslation();
  const s = useApp();
  const v = s.version;
  const connection = s.connected ? (s.demo ? t("help.simulator") : (s.linkUrl ?? t("help.connected"))) : t("help.notConnected");
  const links = helpLinks();

  const [licences, setLicences] = useState(false);
  const closeLicences = useCallback(() => setLicences(false), []);

  return (
    <div className="flex flex-col">
      <DiagnosticsSection />

      <SectionTitle>{t("help.about")}</SectionTitle>
      <Row label={t("help.version")}>
        <span className="num text-xs">{v ? v.version : "—"}</span>
      </Row>
      <Row label={t("help.build")}>
        <span className="num text-xs text-muted">{v?.git || "—"}</span>
      </Row>
      <Row label={t("help.platform")}>
        <span className="text-xs text-muted">{navigator.platform || "—"}</span>
      </Row>
      <Row label={t("help.connection")}>
        <span className="text-xs text-muted truncate max-w-[200px]" title={connection}>
          {connection}
        </span>
      </Row>
      <p className="px-3 pt-2 text-xs text-muted leading-relaxed">
        {branding.name} · {t("app.license")} · {branding.company} ·{" "}
        <button className="text-primary hover:underline" onClick={() => setLicences(true)}>
          {t("licences.open")}
        </button>
      </p>
      {licences && <LicencesDialog onClose={closeLicences} />}

      {links.length > 0 && (
        <>
          <SectionTitle>{t("help.resources")}</SectionTitle>
          {links.map((l) => {
            const Icon = ICONS[l.id];
            return (
              <Row key={l.id} label={t(l.label)}>
                <button className="btn h-6 gap-1.5" onClick={() => void openExternal(l.url)} title={l.url}>
                  <Icon size={13} strokeWidth={1.8} />
                  <span className="text-xs">{t("help.open")}</span>
                  {!l.url.startsWith("mailto:") && <Globe size={11} strokeWidth={1.8} className="text-dim" />}
                </button>
              </Row>
            );
          })}
        </>
      )}

      <SectionTitle>{t("app.shortcuts")}</SectionTitle>
      <Row label={t("app.showShortcuts")}>
        <button className="btn h-6 gap-1.5" onClick={() => s.set({ shortcutsOpen: true })} title="?">
          <Keyboard size={13} strokeWidth={1.8} />
          <span className="text-xs">{t("app.showShortcuts")}</span>
        </button>
      </Row>

      <UpdatesSection />
    </div>
  );
}
