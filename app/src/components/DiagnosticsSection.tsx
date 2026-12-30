// Diagnostics, at the top of Help: download one zip for support, Detailed
// logging, the crash note, warning/error counts and a quick look at the app
// log. Nothing is sent anywhere; the user saves the file and sends it.
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, FolderOpen, SquareArrowOutUpRight } from "lucide-react";
import branding from "../branding.json";
import { ackCrash, recentLog, refreshDiag, saveBundle, setVerbose, useDiag } from "../lib/diag";
import { buildDiagnostics, copyDiagnostics, helpLinks, openExternal } from "../lib/help";
import { errorText } from "../lib/actions";
import { tools } from "../lib/tools";
import { useApp } from "../lib/store";
import { isMobile, showsFolders } from "../lib/platform";
import { openPageMenu, openPageWindow, usePageWindows } from "../lib/pageWindows";
import { Row, SectionTitle } from "./ParamControls";
import { OnOff } from "./HeadingLegend";

const PROBLEM = / (WARN|ERROR) /;
/** The live app log viewer, a Tools page that can have a window of its own. */
const APP_LOG_PAGE = "tools:applog";

export function DiagnosticsSection() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const diag = useDiag((d) => d.status);
  const [withFlight, setWithFlight] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lines, setLines] = useState<string[] | null>(null);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const logWindowOpen = usePageWindows((s) => s.open.includes(APP_LOG_PAGE));
  const issues = helpLinks().find((l) => l.id === "issues");

  useEffect(() => {
    void refreshDiag();
  }, []);

  const loadLog = useCallback(async () => setLines(await recentLog(300)), []);
  // Keep the open log view and the counts fresh while the drawer is open.
  useEffect(() => {
    if (lines === null) return;
    const id = window.setInterval(() => {
      void loadLog();
      void refreshDiag();
    }, 2000);
    return () => window.clearInterval(id);
  }, [lines, loadLog]);

  const download = async () => {
    setSaving(true);
    try {
      const path = await saveBundle(buildDiagnostics(), withFlight);
      if (path) {
        toast("ok", t("diagnostics.saved", { path }));
        if (diag?.unseen_crash) void ackCrash();
      }
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const copy = async () => {
    const ok = await copyDiagnostics();
    toast(ok ? "ok" : "error", t(ok ? "help.copied" : "help.copyFailed"));
  };

  const shown = lines && (onlyProblems ? lines.filter((l) => PROBLEM.test(l)) : lines);
  const warnings = diag?.warnings ?? 0;
  const errors = diag?.errors ?? 0;

  return (
    <>
      <SectionTitle doc="diagnostics">{t("diagnostics.title")}</SectionTitle>
      <div className="px-3 py-2 flex flex-col gap-2">
        {diag?.unseen_crash && (
          <div role="status" className="rounded-[6px] border border-warn/50 bg-warn/10 px-2.5 py-2 text-xs leading-relaxed">
            <div className="font-semibold text-warn">{t("help.crashTitle", { name: branding.name })}</div>
            <p className="text-muted mt-0.5">{t("diagnostics.crashHelp")}</p>
            <button className="mt-1 text-[11px] text-dim hover:text-fg underline" onClick={() => void ackCrash()}>
              {t("help.crashDismiss")}
            </button>
          </div>
        )}
        <p className="text-xs text-muted leading-relaxed">{t("diagnostics.help")}</p>
        <label className="flex items-center gap-2 text-xs text-muted">
          <input type="checkbox" checked={withFlight} onChange={(e) => setWithFlight(e.target.checked)} />
          {t("diagnostics.includeFlight")}
        </label>
        <div className="flex flex-wrap gap-1.5">
          <button className="btn btn-primary h-6 gap-1.5" disabled={saving} onClick={() => void download()}>
            <Download size={13} strokeWidth={1.8} />
            {t(saving ? "diagnostics.saving" : "diagnostics.download")}
          </button>
          <button className="btn h-6" onClick={() => void copy()} title={t("help.problemHelp")}>
            {t("help.copy")}
          </button>
          {issues && (
            <button className="btn h-6" onClick={() => void openExternal(issues.url)}>
              {t("help.openIssues")}
            </button>
          )}
        </div>
      </div>
      <Row label={t("diagnostics.verbose")} help={diag?.forced ? t("diagnostics.forced") : t("diagnostics.verboseHelp")}>
        <OnOff on={!!diag?.verbose} set={(v) => void setVerbose(v)} />
      </Row>
      <Row label={t("diagnostics.appLog")} help={t("diagnostics.counts", { warnings, errors })}>
        <button
          className="btn h-6"
          onClick={() => (lines ? setLines(null) : void loadLog())}
          onContextMenu={isMobile ? undefined : (e) => openPageMenu(e, APP_LOG_PAGE)}
        >
          {t(lines ? "diagnostics.hideLog" : "diagnostics.showLog")}
        </button>
        {!isMobile && (
          <button
            className={`btn h-6 px-1.5 ${logWindowOpen ? "text-primary" : ""}`}
            data-testid="popout-app-log"
            onClick={() => void openPageWindow(APP_LOG_PAGE)}
            onContextMenu={(e) => openPageMenu(e, APP_LOG_PAGE)}
            title={t("diagnostics.popOut")}
            aria-label={t("diagnostics.popOut")}
          >
            <SquareArrowOutUpRight size={12} strokeWidth={1.9} aria-hidden />
          </button>
        )}
        {showsFolders && diag?.log_dir && (
          // An icon, as on the App log page: with its label the row wrapped in longer languages.
          <button className="btn h-6 px-1.5" onClick={() => void tools.reveal(diag.log_dir!).catch(() => {})} title={`${t("help.openLogFolder")}: ${diag.log_dir}`} aria-label={t("help.openLogFolder")}>
            <FolderOpen size={12} strokeWidth={1.9} aria-hidden />
          </button>
        )}
      </Row>
      {shown && (
        <div className="px-3 py-2 flex flex-col gap-1.5">
          <label className="flex items-center gap-2 text-xs text-muted">
            <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} />
            {t("diagnostics.onlyProblems")}
          </label>
          <pre className="max-h-64 overflow-auto rounded-[6px] border border-line bg-bg/60 p-2 text-[10.5px] leading-snug num whitespace-pre-wrap break-all select-text">
            {shown.length === 0
              ? t("diagnostics.empty")
              : shown.map((l, i) => (
                  <div key={i} className={/ ERROR /.test(l) ? "text-bad" : / WARN /.test(l) ? "text-warn" : "text-muted"}>
                    {l}
                  </div>
                ))}
          </pre>
        </div>
      )}
    </>
  );
}
