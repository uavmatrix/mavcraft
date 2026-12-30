// Logs drawer: the always-on telemetry log, bookmarks, the operator log,
// and the list of past logs to replay or export.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResetLink } from "./ResetSection";
import { diffFrom } from "../lib/sectionReset";
import { Bookmark, Download, FolderOpen, Play, RefreshCw, X } from "lucide-react";
import {
  addBookmark,
  closeReplay,
  configureLogging,
  LOG_CHOICES,
  logSettings,
  changeLogFolder,
  forRecordMode,
  MAX_AGE_CHOICES,
  recordMode,
  fmtClock,
  fmtDate,
  fmtDur,
  fmtSize,
  logsApi,
  openReplay,
  opText,
  replayControl,
  setLogLimit,
  SIZE_CHOICES,
  useLogs,
  type LogFile,
  type OpEntry,
} from "../lib/logs";
import { isolate } from "../lib/bidi";
import { showsFolders } from "../lib/device";
import { ExportMenu } from "./ReplayBar";
import { Row, SectionTitle } from "./ParamControls";

export function LogsDrawer() {
  const { t } = useTranslation();
  const status = useLogs((s) => s.status);
  const ls = logSettings();
  const replay = useLogs((s) => s.replay);
  const liveOps = useLogs((s) => s.ops);
  const [files, setFiles] = useState<LogFile[] | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);

  const refresh = () => void logsApi.list().then(setFiles).catch(() => setFiles([]));
  useEffect(refresh, [status?.dir, status?.path]);
  // The size of the running log grows; poll the status while the drawer is open.
  useEffect(() => {
    const id = setInterval(() => void logsApi.status().then((s) => useLogs.getState().set({ status: s })), 2000);
    return () => clearInterval(id);
  }, []);

  const ops = replay ? replay.ops : liveOps;
  // What Reset to defaults would change; the folder stays.
  const logsOld = diffFrom(ls, LOG_CHOICES);
  return (
    <div>
      {replay && (
        <>
          <SectionTitle>{t("logs.replaying")}</SectionTitle>
          <div className="px-3 pb-2 flex items-center gap-2">
            <span className="flex-1 num text-xs truncate" title={replay.path}>
              {replay.name}
            </span>
            <button className="btn h-6" onClick={() => void closeReplay()}>
              <X size={12} /> {t("replay.close")}
            </button>
          </div>
        </>
      )}

      <SectionTitle doc="logRecording">{t("logs.recording")}</SectionTitle>
      <Row label={t("logs.telemetryLog")} help={t("logs.telemetryLogHelp")}>
        <div className="seg">
          {(["always", "armed", "off"] as const).map((m) => (
            <button key={m} data-on={recordMode({ ...ls, enabled: status?.enabled ?? ls.enabled }) === m} onClick={() => void configureLogging(forRecordMode(m))}>
              {t(`logs.record.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      <div className="px-3 py-1.5 border-b border-line/60 text-xs flex items-center gap-2">
        {status?.path ? (
          <>
            <i className="w-2 h-2 rounded-full bg-[#ef4444] animate-pulse" />
            <span className="flex-1 truncate num" title={status.path}>
              {baseName(status.path)}
            </span>
            <span className="num text-muted">{fmtSize(status.bytes)}</span>
          </>
        ) : (
          <span className="text-dim">{status?.enabled ? t("logs.waiting") : t("logs.off")}</span>
        )}
      </div>
      <Row label={t("logs.folder")}>
        <span className="text-[11px] text-muted num truncate max-w-[150px] [unicode-bidi:normal]!" title={status?.dir ?? ""} dir="rtl">
          <bdi dir="ltr">{status?.dir ?? "—"}</bdi>
        </span>
        <button
          className="btn h-6"
          onClick={async () => {
            const d = await logsApi.pickDir();
            if (d) await changeLogFolder(d);
          }}
        >
          {t("logs.change")}
        </button>
        {showsFolders && (
          <button className="btn btn-ghost h-6 w-6 p-0" title={t("logs.showFolder")} onClick={() => void logsApi.openFolder().catch(() => {})}>
            <FolderOpen size={13} />
          </button>
        )}
      </Row>
      <Row label={t("logs.afterFlight")} help={t("logs.afterFlightHelp")}>
        <div className="seg">
          <button data-on={ls.afterFlight} onClick={() => void configureLogging({ afterFlight: true })}>
            {t("common.on")}
          </button>
          <button data-on={!ls.afterFlight} onClick={() => void configureLogging({ afterFlight: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      {/* Five choices don't fit beside the label in the drawer: they get their own line. */}
      <div className="px-3 py-1.5 border-b border-line/60 flex flex-col gap-1">
        <span className="text-sm">{t("logs.maxAge")}</span>
        <div className="seg flex">
          {MAX_AGE_CHOICES.map((d) => (
            <button key={d} className="flex-auto whitespace-nowrap px-1.5" data-on={ls.maxAgeDays === d} onClick={() => void setLogLimit({ maxAgeDays: d })}>
              {d ? t("logs.days", { count: d }) : t("logs.never")}
            </button>
          ))}
        </div>
        <em className="not-italic text-[10.5px] text-dim">{t("logs.maxAgeHelp")}</em>
      </div>
      <div className="px-3 py-1.5 border-b border-line/60 flex flex-col gap-1">
        <span className="text-sm">{t("logs.maxTotal")}</span>
        <div className="seg flex">
          {SIZE_CHOICES.map((gb) => (
            <button key={gb} className="flex-auto whitespace-nowrap px-1.5" data-on={ls.maxTotalGB === gb} onClick={() => void setLogLimit({ maxTotalGB: gb })}>
              {gb ? isolate(`${gb} GB`) : t("common.off")}
            </button>
          ))}
        </div>
        <em className="not-italic text-[10.5px] text-dim">{t("logs.maxTotalHelp")}</em>
      </div>
      <Row label={t("logs.csv")} help={t("logs.csvHelp")}>
        <div className="seg">
          <button data-on={ls.csv} onClick={() => void configureLogging({ csv: true })}>
            {t("common.on")}
          </button>
          <button data-on={!ls.csv} onClick={() => void configureLogging({ csv: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>

      <ResetLink
        changed={Object.keys(logsOld).length > 0}
        onReset={() => {
          void configureLogging(LOG_CHOICES);
          return () => void configureLogging(logsOld);
        }}
      />
      <div className="px-3 py-2 flex gap-2">
        <button className="btn flex-1" onClick={() => void addBookmark()} disabled={!replay && !status?.path} title={t("replay.bookmarkHint")}>
          <Bookmark size={12} /> {t("logs.addBookmark")} <span className="kbd ms-1">B</span>
        </button>
      </div>

      <SectionTitle doc="logOperator">{t(replay ? "logs.opsReplay" : "logs.opsLive")}</SectionTitle>
      <OpList ops={ops} seekable={!!replay} />

      <SectionTitle doc="logFiles">{t("logs.files")}</SectionTitle>
      <div className="px-3 pb-2 flex gap-2">
        <button className="btn btn-primary flex-1" onClick={() => void openReplay()}>
          <FolderOpen size={12} /> {t("logs.openFile")}
        </button>
        <button className="btn btn-ghost h-[26px] w-[26px] p-0" title={t("logs.refresh")} onClick={refresh}>
          <RefreshCw size={12} />
        </button>
      </div>
      {files && files.length === 0 && <p className="px-3 pb-2 text-xs text-dim">{t("logs.none")}</p>}
      {files?.map((f) => {
        const current = f.path === status?.path;
        const open = f.path === replay?.path;
        return (
          <div key={f.path} className={`group flex items-center gap-2 px-3 py-1 border-b border-line/60 ${open ? "bg-primary/10" : ""}`}>
            <div className="flex-1 min-w-0">
              <div className="text-[12.5px] truncate" title={f.path}>
                {f.start_us ? fmtDate(f.start_us) : f.name}
                {current && <span className="ms-1.5 text-[10px] text-[#ef4444] font-semibold">● {t("logs.live")}</span>}
              </div>
              <div className="text-[10.5px] text-dim num">
                {fmtDur(f.end_us - f.start_us)} · {fmtSize(f.size)}
                {f.bookmarks > 0 && (
                  <span className="text-primary ms-1.5">
                    <Bookmark size={9} className="inline -mt-px" /> {f.bookmarks}
                  </span>
                )}
              </div>
            </div>
            <button className="btn h-6 px-2" disabled={current} title={t("logs.replay")} onClick={() => void openReplay(f.path)}>
              <Play size={11} />
            </button>
            <button className="btn btn-ghost h-6 w-6 p-0" title={t("logs.export")} onClick={() => setExporting(f.path)}>
              <Download size={12} />
            </button>
          </div>
        );
      })}
      {exporting && <ExportMenu path={exporting} onClose={() => setExporting(null)} />}
    </div>
  );
}

function OpList({ ops, seekable }: { ops: OpEntry[]; seekable: boolean }) {
  const { t } = useTranslation();
  const shown = ops.slice(-150).reverse();
  if (!shown.length) return <p className="px-3 pb-2 text-xs text-dim">{t("logs.opsNone")}</p>;
  return (
    <div className="max-h-[260px] overflow-y-auto border-b border-line/60">
      {shown.map((o, i) => (
        <button
          key={`${o.t_us}-${i}`}
          disabled={!seekable}
          onClick={() => void replayControl({ seekUs: o.t_us })}
          className={`w-full text-start flex gap-2 px-3 py-[3px] text-[11.5px] leading-snug ${seekable ? "hover:bg-raised" : "cursor-default"}`}
        >
          <span className="num text-dim shrink-0">{fmtClock(o.t_us)}</span>
          <span className={opTone(o)}>{opText(o)}</span>
        </button>
      ))}
    </div>
  );
}

function opTone(o: OpEntry): string {
  switch (o.kind) {
    case "bookmark":
      return "text-primary";
    case "armed":
      return o.armed ? "text-bad font-medium" : "text-fg";
    case "command":
      return o.result === "accepted" ? "text-fg" : "text-warn";
    case "param":
    case "mission":
      return o.ok ? "text-fg" : "text-warn";
    case "link":
      return "text-dim";
    default:
      return "text-muted";
  }
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() ?? p;
}
