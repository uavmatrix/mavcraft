// Log review: open an onboard log (.bin from ArduPilot, .ulg from PX4) and
// graph it with the map and flight timeline in step, read the automatic
// report, export the path to KML/GPX, geotag photos and look up parameters.
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, FileDown, FolderOpen, Loader2, X } from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { inTauri } from "../../lib/core";
import { fmtBytes } from "../../lib/tools";
import { useApp } from "../../lib/store";
import { openTools } from "../../lib/tools";
import { api, closeLog, fmtLogTime, fmtUtc, openLog, reviewError, TABS, useReview, useReviewPrefs } from "../../lib/review";
import { Header } from "./common";
import { FieldTree } from "./review/FieldTree";
import { GeotagPanel } from "./review/GeotagPanel";
import { LogGraph } from "./review/LogGraph";
import { ParamsPanel } from "./review/ParamsPanel";
import { Events, ReportPanel, StatusPill } from "./review/ReportPanel";
import { ReviewMap } from "./review/ReviewMap";
import { Timeline } from "./review/Timeline";

const LOG_FILE = /\.(bin|ulg|tlog)$/i;

export function ReviewPage() {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const loading = useReview((s) => s.loading);
  const tab = useReview((s) => s.tab);
  const report = useReview((s) => s.report);
  const set = useReview((s) => s.set);
  const toast = useApp((s) => s.toast);

  // Drop a log on the window to open it.
  useEffect(() => {
    if (!inTauri) return;
    let un: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((e) => {
        if (e.payload.type !== "drop") return;
        const p = e.payload.paths.find((x) => LOG_FILE.test(x));
        if (p) void openLog(p);
      })
      .then((u) => (un = u));
    return () => un?.();
  }, []);

  const exp = async (format: "kml" | "gpx") => {
    try {
      if (await api.exportPath(format)) toast("ok", t("review.exported", { format: format.toUpperCase() }));
    } catch (e) {
      toast("error", reviewError(e));
    }
  };

  return (
    <div className="absolute inset-0 flex flex-col">
      <Header title={t("review.title")}>
        <button className="btn btn-ghost h-7 px-2 order-first -ms-1 shrink-0 whitespace-nowrap" title={t("logLibrary.backTip")} onClick={() => void openTools("logs")}>
          <ArrowLeft size={13} />
          {t("logLibrary.back")}
        </button>
        {info && (
          <div className="flex items-center gap-2 basis-[120px] min-w-0 grow ms-2 text-[11.5px]">
            <span className="font-medium truncate max-w-[260px]" title={info.path}>
              {info.name}
            </span>
            <span className="text-dim truncate">
              {[info.firmware, fmtLogTime(info.duration_s), fmtBytes(info.size), info.start_utc_us ? fmtUtc(info.start_utc_us) : null].filter(Boolean).join(" · ")}
            </span>
          </div>
        )}
        {info && (
          <div className="seg me-2 shrink-0">
            {TABS.map((x) => (
              <button key={x} data-on={tab === x} onClick={() => set({ tab: x })} className="flex items-center gap-1">
                {t(`review.tabs.${x}`)}
                {x === "report" && report && report.overall !== "pass" && report.overall !== "na" && (
                  <i className={`inline-block w-1.5 h-1.5 rounded-full ${report.overall === "fail" ? "bg-bad" : "bg-warn"}`} />
                )}
              </button>
            ))}
          </div>
        )}
        {info && (
          <>
            <button className="btn btn-ghost h-7 px-2 text-[11.5px] shrink-0" title={t("review.exportTip")} onClick={() => void exp("kml")}>
              <FileDown size={13} />
              KML
            </button>
            <button className="btn btn-ghost h-7 px-2 text-[11.5px] shrink-0" title={t("review.exportTip")} onClick={() => void exp("gpx")}>
              <FileDown size={13} />
              GPX
            </button>
          </>
        )}
        <button className="btn h-7 shrink-0 whitespace-nowrap" onClick={() => void openLog()} disabled={!!loading}>
          {loading ? <Loader2 size={13} className="animate-spin" /> : <FolderOpen size={13} />}
          {t("review.open")}
        </button>
        {info && (
          <button className="btn btn-ghost h-7 w-7 px-0 shrink-0" title={t("review.close")} onClick={() => void closeLog()}>
            <X size={14} />
          </button>
        )}
      </Header>
      {!info ? (
        <Empty />
      ) : tab === "graph" ? (
        <div className="flex-1 flex min-h-0">
          <FieldTree />
          <div className="flex-1 min-w-0 flex flex-col">
            <LogGraph />
            <Timeline />
          </div>
          <div className="w-[34%] max-w-[520px] min-w-[260px] shrink-0 border-s border-line flex flex-col">
            <div className="relative flex-[3] min-h-0">
              <ReviewMap />
            </div>
            <div className="flex-[2] min-h-0 overflow-y-auto border-t border-line">
              {report && (
                <button className="w-full flex items-center gap-2 px-2 py-1.5 border-b border-line text-start text-[11.5px] hover:bg-raised/60" onClick={() => set({ tab: "report" })}>
                  <StatusPill s={report.overall} />
                  <span className="text-muted">{t(`review.overall.${report.overall}`)}</span>
                </button>
              )}
              <Events compact />
            </div>
          </div>
        </div>
      ) : tab === "report" ? (
        <ReportPanel />
      ) : tab === "photos" ? (
        <GeotagPanel />
      ) : (
        <ParamsPanel />
      )}
    </div>
  );
}

function Empty() {
  const { t } = useTranslation();
  const loading = useReview((s) => s.loading);
  const recent = useReviewPrefs((s) => s.recent);
  return (
    <div className="flex-1 flex items-start justify-center pt-[12vh]">
      <div className="w-[460px] flex flex-col gap-3 text-[12px]">
        <h3 className="text-[14px] font-semibold">{t("review.empty.title")}</h3>
        <p className="text-muted">{t("review.empty.body")}</p>
        <div>
          <button className="btn btn-primary" onClick={() => void openLog()} disabled={!!loading}>
            {loading ? <Loader2 size={13} className="animate-spin" /> : <FolderOpen size={13} />}
            {loading ? t("review.loading", { name: loading }) : t("review.open")}
          </button>
        </div>
        {recent.length > 0 && (
          <div className="flex flex-col gap-0.5 pt-2">
            <span className="label">{t("review.empty.recent")}</span>
            {recent.map((p) => (
              <button key={p} className="text-start truncate text-muted hover:text-fg num text-[11.5px]" title={p} onClick={() => void openLog(p)}>
                {p.split(/[\\/]/).pop()}
                <span className="text-dim ms-2">{p.slice(0, Math.max(0, p.length - (p.split(/[\\/]/).pop()?.length ?? 0) - 1))}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
