// Tools > App log: the app's own log, live. Level filter, search, pause and
// copy. Pop it out (the icon in the Tools list, or Help > Diagnostics > App log)
// to keep it on another monitor while flying.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDownToLine, Copy, FolderOpen, Pause, Play, Search, Trash2 } from "lucide-react";
import { APP_LOG_KEEP, filterLines, lineLevel, mergeTail, type AppLogFilter } from "../../lib/appLog";
import { recentLog, refreshDiag, useDiag } from "../../lib/diag";
import { definePrefs } from "../../lib/prefs";
import { tools } from "../../lib/tools";
import { useApp } from "../../lib/store";
import { Header } from "./common";
import { ExportMenu } from "../../components/ExportMenu";
import { exportAppLogFile, exportText, fileStamp } from "../../lib/logExport";

const FILTERS: AppLogFilter[] = ["all", "info", "warn", "error"];
/** Most lines drawn at once; the rest stay in the tail (copy takes them all). */
const DRAW = 2000;

export const useAppLogPrefs = definePrefs("appLog", { filter: "all" as AppLogFilter });

const COLOUR = { error: "text-bad", warn: "text-warn", info: "text-muted", debug: "text-dim" } as const;

export function AppLogPage() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const prefs = useAppLogPrefs();
  const logDir = useDiag((d) => d.status?.log_dir ?? null);
  // The tail kept (also what the next poll overlaps), and how many of its first lines Clear hid.
  const [tail, setTail] = useState<{ all: string[]; hidden: number }>({ all: [], hidden: 0 });
  const lines = useMemo(() => (tail.hidden ? tail.all.slice(tail.hidden) : tail.all), [tail]);
  const [paused, setPaused] = useState(false);
  const [search, setSearch] = useState("");
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);

  // Poll the core's newest lines; pause keeps the view still.
  useEffect(() => {
    if (paused) return;
    let alive = true;
    const pull = async () => {
      const next = await recentLog(500);
      if (!alive) return;
      setTail((prev) => {
        if (next.length === 0) return prev;
        const full = mergeTail(prev.all, next, Infinity);
        if (full === prev.all) return prev;
        const drop = Math.max(0, full.length - APP_LOG_KEEP);
        return { all: drop ? full.slice(drop) : full, hidden: Math.max(0, prev.hidden - drop) };
      });
    };
    void pull();
    void refreshDiag();
    const id = window.setInterval(() => void pull(), 1000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [paused]);

  const shown = useMemo(() => filterLines(lines, prefs.filter, search), [lines, prefs.filter, search]);
  const drawn = shown.length > DRAW ? shown.slice(shown.length - DRAW) : shown;
  const counts = useMemo(() => {
    let w = 0;
    let e = 0;
    for (const l of lines) {
      const lv = lineLevel(l);
      if (lv === "warn") w++;
      else if (lv === "error") e++;
    }
    return { w, e };
  }, [lines]);

  // Stay at the newest line unless the user scrolled up to read.
  useEffect(() => {
    const el = box.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [drawn, follow]);
  const onScroll = () => {
    const el = box.current;
    if (el) setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shown.join("\n"));
      toast("ok", t("appLog.copied", { count: shown.length }));
    } catch {
      toast("error", t("help.copyFailed"));
    }
  };

  return (
    <div className="absolute inset-0 flex flex-col" data-app-log>
      <Header title={t("tools.pages.applog")}>
        <span className="text-[11px] text-dim num" title={t("appLog.countsTip")}>
          {t("appLog.counts", { lines: lines.length, warnings: counts.w, errors: counts.e })}
        </span>
        <div className="seg" role="radiogroup" aria-label={t("appLog.level")}>
          {FILTERS.map((f) => (
            <button key={f} role="radio" aria-checked={prefs.filter === f} data-on={prefs.filter === f} onClick={() => prefs.set({ filter: f })}>
              {t(`appLog.filters.${f}`)}
            </button>
          ))}
        </div>
        <div className="relative">
          <Search size={12} className="absolute start-2 top-2 text-dim" />
          <input className="input ps-6 w-44" placeholder={t("appLog.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <button className={`btn gap-1.5 ${paused ? "text-primary" : ""}`} onClick={() => setPaused(!paused)} title={t(paused ? "appLog.resumeTip" : "appLog.pauseTip")}>
          {paused ? <Play size={12} aria-hidden /> : <Pause size={12} aria-hidden />}
          {t(paused ? "appLog.resume" : "appLog.pause")}
        </button>
        <button className="btn gap-1.5" onClick={() => void copy()} disabled={shown.length === 0} title={t("appLog.copyTip")}>
          <Copy size={12} aria-hidden />
          {t("appLog.copy")}
        </button>
        <ExportMenu
          choices={[
            { id: "shown", label: t("appLog.exportShown", { count: shown.length }), run: () => void exportText(`mavcraft-log-${fileStamp()}.txt`, shown.join("\n") + "\n") },
            { id: "file", label: t("appLog.exportFile"), run: () => void exportAppLogFile() },
          ]}
        />
        <button className="btn btn-ghost px-1.5" onClick={() => setTail((p) => ({ all: p.all, hidden: p.all.length }))} title={t("appLog.clearTip")} aria-label={t("appLog.clearTip")}>
          <Trash2 size={13} aria-hidden />
        </button>
        {logDir && (
          <button className="btn btn-ghost px-1.5" onClick={() => void tools.reveal(logDir).catch(() => {})} title={t("help.openLogFolder")} aria-label={t("help.openLogFolder")}>
            <FolderOpen size={13} aria-hidden />
          </button>
        )}
      </Header>
      <div className="relative flex-1 min-h-0">
        <div
          ref={box}
          onScroll={onScroll}
          className="absolute inset-0 overflow-auto px-3 py-2 text-[11px] leading-snug num select-text whitespace-pre-wrap break-all"
        >
          {shown.length > DRAW && <div className="text-dim pb-1">{t("appLog.older", { count: shown.length - DRAW })}</div>}
          {drawn.length === 0 ? (
            <p className="text-dim">{t(lines.length === 0 ? "diagnostics.empty" : "appLog.noMatch")}</p>
          ) : (
            drawn.map((l, i) => (
              <div key={shown.length - drawn.length + i} className={COLOUR[lineLevel(l)]}>
                {l}
              </div>
            ))
          )}
        </div>
        {!follow && drawn.length > 0 && (
          <button className="btn btn-primary absolute end-4 bottom-3 h-6 gap-1.5 shadow-lg" onClick={() => setFollow(true)}>
            <ArrowDownToLine size={12} aria-hidden />
            {t("appLog.latest")}
          </button>
        )}
      </div>
    </div>
  );
}
