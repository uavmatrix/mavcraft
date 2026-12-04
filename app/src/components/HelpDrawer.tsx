// Help: version and build, links, keyboard shortcuts, "Report a problem" and
// the update check. Opened from the right-edge tabs or the ⌘K palette.
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, Bug, ExternalLink, Mail, MessageSquare, Store } from "lucide-react";
import branding from "../branding.json";
import { buildDiagnostics, copyDiagnostics, helpLinks, openExternal, SHORTCUTS } from "../lib/help";
import { ackCrash, saveBundle, useDiag } from "../lib/diag";
import { errorText } from "../lib/actions";
import { tools } from "../lib/tools";
import { useApp } from "../lib/store";
import { Row, SectionTitle } from "./ParamControls";
import { UpdatesSection } from "./UpdatesSection";
import { LicencesDialog } from "./LicencesDialog";

const ICONS = { docs: BookOpen, forum: MessageSquare, issues: Bug, store: Store, support: Mail } as const;

export function HelpDrawer() {
  const { t } = useTranslation();
  const s = useApp();
  const v = s.version;
  const connection = s.connected ? (s.demo ? t("help.simulator") : (s.linkUrl ?? t("help.connected"))) : t("help.notConnected");
  const links = helpLinks();

  const diag = useDiag((d) => d.status);
  const [licences, setLicences] = useState(false);
  const closeLicences = useCallback(() => setLicences(false), []);
  const [withFlight, setWithFlight] = useState(false);
  const [saving, setSaving] = useState(false);
  const bundle = async () => {
    setSaving(true);
    try {
      const path = await saveBundle(buildDiagnostics(), withFlight);
      if (path) {
        s.toast("ok", t("help.bundleSaved", { path }));
        if (diag?.unseen_crash) void ackCrash();
      }
    } catch (e) {
      s.toast("error", errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const report = async () => {
    const ok = await copyDiagnostics();
    s.toast(ok ? "ok" : "error", t(ok ? "help.copied" : "help.copyFailed"));
  };

  return (
    <div className="flex flex-col">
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
                  <ExternalLink size={11} strokeWidth={1.8} className="text-dim" />
                </button>
              </Row>
            );
          })}
        </>
      )}

      <SectionTitle>{t("app.shortcuts")}</SectionTitle>
      {SHORTCUTS.map((k) => (
        <Row key={k.keys} label={t(k.label)}>
          <span className="kbd">{k.keys}</span>
        </Row>
      ))}

      <SectionTitle>{t("help.problem")}</SectionTitle>
      <div className="px-3 py-2 flex flex-col gap-2">
        {diag?.unseen_crash && (
          <div role="status" className="rounded-[6px] border border-warn/50 bg-warn/10 px-2.5 py-2 text-xs leading-relaxed">
            <div className="font-semibold text-warn">{t("help.crashTitle", { name: branding.name })}</div>
            <p className="text-muted mt-0.5">{t("help.crashHelp")}</p>
            <button className="mt-1 text-[11px] text-dim hover:text-fg underline" onClick={() => void ackCrash()}>
              {t("help.crashDismiss")}
            </button>
          </div>
        )}
        <p className="text-xs text-muted leading-relaxed">{t("help.bundleHelp")}</p>
        <label className="flex items-center gap-2 text-xs text-muted">
          <input type="checkbox" checked={withFlight} onChange={(e) => setWithFlight(e.target.checked)} />
          {t("help.bundleFlight")}
        </label>
        <div className="flex gap-1.5">
          <button className="btn btn-primary h-6" disabled={saving} onClick={() => void bundle()}>
            {t(saving ? "help.bundleSaving" : "help.bundle")}
          </button>
          {diag?.log_dir && (
            <button className="btn h-6" onClick={() => void tools.reveal(diag.log_dir!).catch(() => {})} title={diag.log_dir}>
              {t("help.openLogFolder")}
            </button>
          )}
        </div>
        <p className="text-xs text-muted leading-relaxed pt-1">{t("help.problemHelp")}</p>
        <div className="flex gap-1.5">
          <button className="btn h-6 gap-1.5" onClick={() => void report()}>
            {t("help.copy")}
          </button>
          {links.some((l) => l.id === "issues") && (
            <button className="btn h-6" onClick={() => void openExternal(links.find((l) => l.id === "issues")!.url)}>
              {t("help.openIssues")}
            </button>
          )}
        </div>
      </div>

      <UpdatesSection />
    </div>
  );
}
