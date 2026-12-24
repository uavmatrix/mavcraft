// Logs: every log on this computer in one place, as a table or as flight
// cards. Telemetry MavCraft recorded (.tlog) and onboard logs downloaded from
// vehicles (.bin, .ulg) sit side by side; the vehicle's own logs are one
// filter away; the recording settings are a side panel. Review opens the
// log in the Review page, Replay plays a tlog back as if live.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Bookmark,
  Car,
  FolderOpen,
  LayoutGrid,
  LineChart,
  Loader2,
  MoreHorizontal,
  Plane,
  Play,
  Rows3,
  Search,
  Settings2,
  Ship,
  Trash2,
  EyeOff,
  X,
} from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { inTauri } from "../../lib/core";
import {
  byDay,
  dayLabel,
  fmtLen,
  fmtTimeOfDay,
  isBench,
  libraryApi,
  matchesFilter,
  matchesSearch,
  refreshLibrary,
  reviewLog,
  trackPath,
  useLibrary,
  useLibraryPrefs,
  wantSummary,
  type LibraryFile,
  type LibraryFilter,
  type LogSummary,
} from "../../lib/logLibrary";
import { configureLogging, fmtSize, forRecordMode, logSettings, logsApi, MAX_AGE_CHOICES, openReplay, recordMode, useLogs } from "../../lib/logs";
import { useApp } from "../../lib/store";
import { setAutoLogs, setLogDir, useTools } from "../../lib/tools";
import { useHasVehicle } from "./common";
import { VehicleLogs } from "./LogsPage";
import { DroneIcon } from "./logIcons";
import { isolate } from "../../lib/bidi";

const LOG_FILE = /\.(bin|ulg|tlog)$/i;

const fmtBig = (b: number) => (b >= 1024 ** 3 ? isolate(`${(b / 1024 ** 3).toFixed(1)} GB`) : fmtSize(b));

const review = (path: string) => reviewLog(path);

/**
 * A ref factory: an element given `ref={visible(path)}` asks for that log's
 * summary once it scrolls into view, so long lists only read what is shown.
 */
function useWhenVisible() {
  const obs = useRef<IntersectionObserver | null>(null);
  useEffect(() => () => obs.current?.disconnect(), []);
  return useCallback((path: string) => (el: Element | null) => {
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") return void wantSummary(path);
    obs.current ??= new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const p = (e.target as HTMLElement).dataset.logPath;
          if (p) wantSummary(p);
          obs.current?.unobserve(e.target);
        }
      },
      { rootMargin: "300px" },
    );
    (el as HTMLElement).dataset.logPath = path;
    obs.current.observe(el);
  }, []);
}

export function LogsHome() {
  const { t } = useTranslation();
  const files = useLibrary((s) => s.files);
  const loading = useLibrary((s) => s.loading);
  const view = useLibraryPrefs((s) => s.view);
  const filter = useLibraryPrefs((s) => s.filter);
  const settingsOpen = useLibraryPrefs((s) => s.settingsOpen);
  const setPrefs = useLibraryPrefs((s) => s.set);
  const summaries = useLibrary((s) => s.summaries);
  const status = useLogs((s) => s.status);
  const hasVehicle = useHasVehicle();
  const [q, setQ] = useState("");

  useEffect(() => {
    void refreshLibrary();
    if (!inTauri) return;
    // A pop-out window has no status until asked: ask now, so the log being
    // recorded isn't shown as unreadable meanwhile.
    void logsApi.status().then((s) => useLogs.getState().set({ status: s }));
    // The running log grows and new logs appear: keep the list and the status fresh.
    const id = setInterval(() => {
      void logsApi.status().then((s) => useLogs.getState().set({ status: s }));
    }, 2000);
    const id2 = setInterval(() => void refreshLibrary(), 15_000);
    return () => {
      clearInterval(id);
      clearInterval(id2);
    };
  }, []);
  // A log that just finished shows up at once.
  useEffect(() => void refreshLibrary(), [status?.path]);

  // Drop a log on the window to review it.
  useEffect(() => {
    if (!inTauri) return;
    let un: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((e) => {
        if (e.payload.type !== "drop") return;
        const p = e.payload.paths.find((x) => LOG_FILE.test(x));
        if (p) void review(p);
      })
      .then((u) => (un = u));
    return () => un?.();
  }, []);

  const all = files ?? [];
  const counts = {
    all: all.length,
    recorded: all.filter((f) => matchesFilter(f, "recorded")).length,
    downloaded: all.filter((f) => matchesFilter(f, "downloaded")).length,
  };
  const shown = useMemo(
    () => (files ?? []).filter((f) => matchesFilter(f, filter) && matchesSearch(f, summaries[f.path], q)),
    [files, filter, summaries, q],
  );
  const pickOpen = async () => {
    const p = await import("../../lib/review").then((m) => m.api.pick(undefined)).catch(() => null);
    if (p) await review(p);
  };

  return (
    <div className="rail-full absolute inset-0 flex flex-col">
      {/* Labels never wrap; the search box gives way first, then a second line starts. */}
      <div className="flex flex-wrap justify-end items-center gap-x-2 gap-y-1.5 tools-header px-3 rail-pad-3 min-h-10 py-1 border-b border-line shrink-0 whitespace-nowrap" data-toolbar>
        <h2 className="text-[13px] font-semibold pe-1 me-auto shrink-0">{t("tools.pages.logs")}</h2>
        <div className="seg shrink-0">
          {(["all", "recorded", "downloaded", "vehicle"] as LibraryFilter[]).map((f) => (
            <button key={f} data-on={filter === f} onClick={() => setPrefs({ filter: f })} className="flex items-center gap-1">
              {f === "vehicle" && <DroneIcon size={12} />}
              {t(`logLibrary.filter.${f}`)}
              {f !== "vehicle" && <span className="num text-dim text-[10.5px]">{counts[f]}</span>}
              {f === "vehicle" && hasVehicle && <i className="inline-block w-1.5 h-1.5 rounded-full bg-ok" />}
            </button>
          ))}
        </div>
        {filter !== "vehicle" && (
          <label className="flex items-center gap-1.5 h-[26px] basis-[96px] min-w-[96px] grow-9999 max-w-[220px] px-2 rounded-md border border-line text-dim">
            <Search size={13} />
            <input className="bg-transparent outline-none flex-1 min-w-0 text-fg text-[12px]" placeholder={t("logLibrary.search")} value={q} onChange={(e) => setQ(e.target.value)} />
            {q && (
              <button onClick={() => setQ("")} title={t("logLibrary.clearSearch")}>
                <X size={12} />
              </button>
            )}
          </label>
        )}
        <span className="flex-1" />
        {filter !== "vehicle" && (
          <div className="seg shrink-0" title={t("logLibrary.viewTip")}>
            <button data-on={view === "table"} onClick={() => setPrefs({ view: "table" })} title={t("logLibrary.view.table")} aria-label={t("logLibrary.view.table")}>
              <Rows3 size={13} />
            </button>
            <button data-on={view === "cards"} onClick={() => setPrefs({ view: "cards" })} title={t("logLibrary.view.cards")} aria-label={t("logLibrary.view.cards")}>
              <LayoutGrid size={13} />
            </button>
          </div>
        )}
        <button className="btn h-7 shrink-0" onClick={() => void pickOpen()}>
          <FolderOpen size={13} />
          {t("logLibrary.openFile")}
        </button>
        <button className="btn btn-ghost h-7 shrink-0" onClick={() => void logsApi.openFolder().catch(() => {})}>
          <FolderOpen size={13} />
          {t("logLibrary.showFolder")}
        </button>
        <button className="btn h-7 shrink-0" data-on={settingsOpen} onClick={() => setPrefs({ settingsOpen: !settingsOpen })}>
          <Settings2 size={13} />
          {t("logLibrary.recording")}
        </button>
      </div>
      <RecordingStrip />
      <div className="flex-1 flex min-h-0">
        <div className={`flex-1 min-w-0 overflow-y-auto ${settingsOpen ? "" : "rail-pad"}`}>
          {filter === "vehicle" ? (
            <VehicleLogs />
          ) : files === null ? (
            <p className="p-4 text-[12px] text-dim flex items-center gap-2">{loading && <Loader2 size={13} className="animate-spin" />}</p>
          ) : shown.length === 0 ? (
            <EmptyLibrary searching={!!q} />
          ) : view === "cards" ? (
            <Cards files={shown} />
          ) : (
            <Table files={shown} />
          )}
        </div>
        {settingsOpen && <SettingsPanel onClose={() => setPrefs({ settingsOpen: false })} />}
      </div>
    </div>
  );
}

function RecordingStrip() {
  const { t } = useTranslation();
  const status = useLogs((s) => s.status);
  const ls = logSettings();
  const mode = recordMode({ ...ls, enabled: status?.enabled ?? ls.enabled });
  const now = Date.now() * 1000;
  return (
    <div className="tools-header flex items-center gap-2.5 h-8 px-3 rail-pad-3 border-b border-line bg-panel/60 text-[11.5px] shrink-0">
      {status?.path ? (
        <>
          <i className="w-2 h-2 rounded-full bg-bad animate-pulse" />
          <b className="font-semibold">{t("logLibrary.recordingNow")}</b>
          <span className="num text-muted">
            {fmtLen((now - status.start_us) / 1e6)} · {fmtSize(status.bytes)}
          </span>
          <span className="num text-dim truncate" title={status.path}>
            {status.path.split(/[\\/]/).pop()}
          </span>
        </>
      ) : (
        <span className="text-dim">{status?.error ? t("logLibrary.recordError", { error: status.error }) : mode === "off" ? t("logLibrary.notRecording") : t("logLibrary.waiting")}</span>
      )}
      <span className="flex-1" />
      <button className="inline-flex items-center gap-1 h-[18px] px-1.5 rounded bg-raised text-[10.5px] text-muted whitespace-nowrap hover:text-fg" onClick={() => useLibraryPrefs.getState().set({ settingsOpen: true })}>
        {t(`logs.record.${mode}`)}
      </button>
      {ls.maxAgeDays > 0 && <span className="inline-flex items-center gap-1 h-[18px] px-1.5 rounded bg-raised text-[10.5px] text-muted whitespace-nowrap">{t("logLibrary.deleteAfter", { count: ls.maxAgeDays })}</span>}
    </div>
  );
}

function EmptyLibrary({ searching }: { searching: boolean }) {
  const { t } = useTranslation();
  const dir = useLogs((s) => s.status?.dir);
  if (searching) return <p className="p-4 text-[12px] text-dim">{t("logLibrary.noMatch")}</p>;
  return (
    <div className="max-w-[520px] mx-auto pt-[10vh] flex flex-col gap-2 text-[12px]">
      <h3 className="text-[14px] font-semibold">{t("logLibrary.empty.title")}</h3>
      <p className="text-muted">{t("logLibrary.empty.body")}</p>
      {dir && <p className="num text-dim text-[11px] break-all">{dir}</p>}
    </div>
  );
}

function VehicleIcon({ cls, size = 13 }: { cls?: string; size?: number }) {
  if (cls === "plane" || cls === "vtol") return <Plane size={size} className="text-dim shrink-0" />;
  if (cls === "rover") return <Car size={size} className="text-dim shrink-0" />;
  if (cls === "boat" || cls === "sub") return <Ship size={size} className="text-dim shrink-0" />;
  return <DroneIcon size={size} className="text-dim shrink-0" />;
}

function KindTag({ kind }: { kind: LibraryFile["kind"] }) {
  const cls = kind === "tlog" ? "bg-[#6aa9ff]/15 text-[#9cc4ff]" : kind === "bin" ? "bg-primary-soft text-primary" : "bg-ok/15 text-ok";
  return <span className={`inline-flex items-center h-[17px] px-1.5 rounded-sm num text-[9.5px] font-semibold tracking-wide uppercase ${cls}`}>{kind}</span>;
}

function ReportChip({ s }: { s: LogSummary }) {
  const { t } = useTranslation();
  if (s.report === "na") return null;
  const tone = s.report === "pass" ? "bg-ok/12 text-ok" : s.report === "warn" ? "bg-warn/14 text-warn" : "bg-bad/14 text-bad";
  const text = s.report === "pass" ? t("logLibrary.reportOk") : t(`logLibrary.report.${s.report}`, { check: s.worst ? t(`review.check.${s.worst}.title`, { defaultValue: s.worst }) : "" });
  return <span className={`inline-flex items-center h-[18px] px-1.5 rounded text-[10.5px] whitespace-nowrap ${tone}`}>{text}</span>;
}

/** Name of the vehicle a log came from: its firmware banner, else its class. */
function vehicleName(f: LibraryFile, s: LogSummary | null | false | undefined, t: (k: string) => string): string {
  if (s && s.firmware) return s.firmware.replace(/\s*\([0-9a-f]{6,}\)\s*$/i, "");
  if (s) return t(`logLibrary.vehicleClass.${s.vehicle}`);
  return f.kind === "tlog" ? "…" : "";
}

function Actions({ f, compact }: { f: LibraryFile; compact?: boolean }) {
  const { t } = useTranslation();
  const [menu, setMenu] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const toast = useApp((s) => s.toast);
  const del = async () => {
    if (!confirm) return setConfirm(true);
    setMenu(false);
    setConfirm(false);
    try {
      await libraryApi.remove(f.path);
      toast("ok", t("logLibrary.deleted", { name: f.name }));
    } catch (e) {
      toast("error", String((e as { detail?: string }).detail ?? e));
    }
    void refreshLibrary();
  };
  const anon = async () => {
    setMenu(false);
    try {
      const r = await libraryApi.anonymize(f.path);
      const name = r.path.split(/[\\/]/).pop() ?? r.path;
      toast("ok", t("logLibrary.anonDone", { name, moved: r.moved }));
    } catch (e) {
      toast("error", String((e as { detail?: string }).detail ?? e));
    }
    void refreshLibrary();
  };
  return (
    <span
      className="inline-flex items-center gap-1 relative"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onBlur={(e) => {
        // Close the menu once focus leaves the actions, not when it moves into the menu.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setMenu(false);
          setConfirm(false);
        }
      }}
    >
      <button className="btn btn-primary h-[22px] px-2 text-[11px]" onClick={() => void review(f.path)}>
        <LineChart size={12} />
        {t("logLibrary.review")}
      </button>
      {f.kind === "tlog" && (
        <button className="btn h-[22px] px-2 text-[11px]" title={t("logLibrary.replayTip")} onClick={() => void openReplay(f.path)}>
          <Play size={11} />
          {!compact && t("logLibrary.replay")}
        </button>
      )}
      <button className="btn btn-ghost h-[22px] w-[22px] p-0" title={t("logLibrary.showInFolder")} onClick={() => void logsApi.openFolder(f.path).catch(() => {})}>
        <FolderOpen size={12} />
      </button>
      <button className="btn btn-ghost h-[22px] w-[22px] p-0" title={t("logLibrary.more")} onClick={() => setMenu((m) => !m)}>
        <MoreHorizontal size={12} />
      </button>
      {menu && (
        <div className="absolute end-0 top-6 z-20 min-w-[170px] rounded-md border border-line bg-panel shadow-lg py-1 text-[12px]">
          {(f.kind === "tlog" || f.kind === "bin") && (
            <button className="w-full flex items-center gap-2 px-3 py-1.5 text-start hover:bg-raised" title={t("logLibrary.anonTip")} onClick={() => void anon()}>
              <EyeOff size={12} />
              {t("logLibrary.anon")}
            </button>
          )}
          <button className={`w-full flex items-center gap-2 px-3 py-1.5 text-start hover:bg-raised ${confirm ? "text-bad" : ""}`} onClick={() => void del()}>
            <Trash2 size={12} />
            {confirm ? t("logLibrary.deleteConfirm") : t("logLibrary.delete")}
          </button>
        </div>
      )}
    </span>
  );
}

/** The log being written right now: its file on disk lags behind (buffered), and it isn't finished. */
function useRecording() {
  const path = useLogs((s) => s.status?.path ?? null);
  const bytes = useLogs((s) => s.status?.bytes ?? 0);
  const start = useLogs((s) => s.status?.start_us ?? 0);
  // Until the recorder was asked, any log may be the one being written:
  // its summary says nothing yet (shown as still loading).
  const known = useLogs((s) => s.status !== null) || !inTauri;
  return { path, bytes, start, known };
}

function RecordingChip() {
  const { t } = useTranslation();
  return (
    <span className="inline-flex items-center gap-1 h-[18px] px-1.5 rounded bg-raised text-[10.5px] text-fg whitespace-nowrap">
      <i className="w-1.5 h-1.5 rounded-full bg-bad animate-pulse" />
      {t("logLibrary.recordingNow")}
    </span>
  );
}

function Table({ files }: { files: LibraryFile[] }) {
  const { t } = useTranslation();
  const visible = useWhenVisible();
  const summaries = useLibrary((s) => s.summaries);
  const rec = useRecording();
  const [sel, setSel] = useState<string | null>(null);
  return (
    <table className="w-full text-[12px] whitespace-nowrap">
      <thead>
        <tr className="text-[10.5px] text-dim text-start border-b border-line">
          <th className="font-normal text-start ps-3 pe-2 py-1.5 w-14">{t("logLibrary.col.time")}</th>
          <th className="font-normal text-start pe-2 w-14">{t("logLibrary.col.type")}</th>
          <th className="font-normal text-start">{t("logLibrary.col.vehicle")}</th>
          <th className="font-normal text-end px-2 w-[70px]">{t("logLibrary.col.length")}</th>
          <th className="font-normal text-end px-2 w-[70px]">{t("logLibrary.col.armed")}</th>
          <th className="font-normal text-end px-2 w-[84px]">{t("logLibrary.col.size")}</th>
          <th className="font-normal text-start px-2 w-[200px]">{t("logLibrary.col.notes")}</th>
          <th className="w-[230px]" />
        </tr>
      </thead>
      {byDay(files).map((g) => (
        <tbody key={g.day}>
          <tr>
            <td colSpan={8} className="ps-3 h-6 bg-panel/50 text-[10.5px] text-dim font-semibold tracking-wide uppercase">
              {dayLabel(g.first)}
            </td>
          </tr>
          {g.files.map((f) => {
            const live = f.path === rec.path;
            const s = rec.known ? summaries[f.path] : undefined;
            const on = sel === f.path;
            // The summary of a log being written is of the part on disk when it was read.
            const len = live && rec.start ? (Date.now() * 1000 - rec.start) / 1e6 : s ? s.duration_s : f.duration_s;
            return (
              <tr
                key={f.path}
                ref={visible(f.path)}
                className={`group border-b border-line/40 h-[30px] cursor-default ${on ? "bg-primary-soft" : "hover:bg-raised/40"}`}
                onClick={() => setSel(f.path)}
                onDoubleClick={() => void review(f.path)}
              >
                <td className="ps-3 pe-2 num text-muted">{fmtTimeOfDay(f.start_us)}</td>
                <td className="pe-2">
                  <KindTag kind={f.kind} />
                </td>
                <td className="max-w-0 w-full">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <VehicleIcon cls={s ? s.vehicle : undefined} />
                    <span className="font-medium truncate shrink-0 max-w-[45%]">{vehicleName(f, s, t)}</span>
                    <span className="num text-dim text-[10.5px] truncate" title={f.path}>
                      {f.name}
                    </span>
                  </span>
                </td>
                <td className="num text-end px-2">{fmtLen(len)}</td>
                <td className={`num text-end px-2 ${s && s.flight_s > 0 ? "" : "text-dim"}`}>{s && s.flight_s > 0 ? fmtLen(s.flight_s) : s ? "—" : ""}</td>
                <td className="num text-end text-muted px-2">{fmtSize(live ? Math.max(f.size, rec.bytes) : f.size)}</td>
                <td className="px-2">
                  <span className="flex items-center gap-1">
                    {live && <RecordingChip />}
                    {s === null && <Loader2 size={11} className="animate-spin text-dim" />}
                    {s === false && !live && <span className="text-dim text-[10.5px]">{t("logLibrary.unreadable")}</span>}
                    {!live && isBench(f, s) && <span className="inline-flex items-center gap-1 h-[18px] px-1.5 rounded bg-raised text-[10.5px] text-muted whitespace-nowrap">{t("logLibrary.bench")}</span>}
                    {f.bookmarks > 0 && (
                      <span className="inline-flex items-center gap-1 h-[18px] px-1.5 rounded bg-raised text-[10.5px] text-muted whitespace-nowrap" title={t("logLibrary.bookmarks", { count: f.bookmarks })}>
                        <Bookmark size={10} />
                        {f.bookmarks}
                      </span>
                    )}
                    {s && !live && !isBench(f, s) && <ReportChip s={s} />}
                  </span>
                </td>
                <td className="text-end pe-2">
                  <span className={on ? "" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"}>
                    <Actions f={f} />
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      ))}
      <tbody>
        <tr>
          <td colSpan={8} className="px-3 py-2.5 text-[11px] text-dim">
            {t("logLibrary.hint")}
          </td>
        </tr>
      </tbody>
    </table>
  );
}

function Cards({ files }: { files: LibraryFile[] }) {
  const { t } = useTranslation();
  const visible = useWhenVisible();
  const summaries = useLibrary((s) => s.summaries);
  const rec = useRecording();
  const [hideBench, setHideBench] = useState(true);
  // The log being recorded hasn't flown yet, but it isn't a bench session either.
  const bench1 = (f: LibraryFile) => rec.known && f.path !== rec.path && isBench(f, summaries[f.path]);
  const list = hideBench ? files.filter((f) => !bench1(f)) : files;
  const bench = files.length - files.filter((f) => !bench1(f)).length;
  return (
    <div className="p-3 flex flex-col gap-3">
      {bench > 0 && (
        <label className="flex items-center gap-2 text-[11.5px] text-muted cursor-pointer w-fit">
          <input type="checkbox" className="accent-(--primary)" checked={hideBench} onChange={(e) => setHideBench(e.target.checked)} />
          {t("logLibrary.hideBench", { count: bench })}
        </label>
      )}
      {byDay(list).map((g) => (
        <section key={g.day} className="flex flex-col gap-2">
          <h4 className="text-[10.5px] text-dim font-semibold tracking-wide uppercase">{dayLabel(g.first)}</h4>
          <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))" }}>
            {g.files.map((f) => (
              <div key={f.path} ref={visible(f.path)}>
                <Card f={f} s={rec.known ? summaries[f.path] : undefined} live={f.path === rec.path ? rec : undefined} />
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/** `live`: the log is being recorded (bytes written so far, start time). */
function Card({ f, s, live }: { f: LibraryFile; s: LogSummary | null | false | undefined; live?: { bytes: number; start: number } }) {
  const { t } = useTranslation();
  const d = s ? trackPath(s.track, 400, 120) : "";
  const len =
    live?.start ? (Date.now() * 1000 - live.start) / 1e6 : s && s.flight_s > 0 ? s.flight_s : s ? s.duration_s : f.duration_s;
  return (
    <div className="rounded-lg border border-line bg-panel overflow-hidden flex flex-col" onDoubleClick={() => void review(f.path)}>
      <div className="relative h-[120px] bg-[#18211d]">
        {d ? (
          <svg viewBox="0 0 400 120" preserveAspectRatio="xMidYMid meet" className="absolute inset-0 w-full h-full">
            <path d={d} fill="none" stroke="var(--primary)" strokeWidth={1.8} strokeLinejoin="round" />
          </svg>
        ) : (
          <span className="absolute inset-0 flex items-center justify-center text-[11px] text-dim">
            {s === null || s === undefined ? <Loader2 size={13} className="animate-spin" /> : live !== undefined ? null : t("logLibrary.noTrack")}
          </span>
        )}
        <span className="absolute start-2 top-2 inline-flex items-center h-[18px] px-1.5 rounded bg-black/60 text-[10.5px] num text-fg">{fmtTimeOfDay(f.start_us)}</span>
        {live !== undefined ? (
          <span className="absolute end-2 top-2">
            <RecordingChip />
          </span>
        ) : (
          s &&
          !isBench(f, s) && (
            <span className="absolute end-2 top-2">
              <ReportChip s={s} />
            </span>
          )
        )}
      </div>
      <div className="px-2.5 pt-2 pb-2.5 flex flex-col gap-1.5 text-[12px]">
        <div className="flex items-center gap-1.5 min-w-0">
          <VehicleIcon cls={s ? s.vehicle : undefined} size={14} />
          <b className="font-semibold shrink-0" title={vehicleName(f, s, t)}>
            {vehicleName(f, s, t).split(" ")[0]}
          </b>
          <span className="text-dim text-[10.5px] truncate">{vehicleName(f, s, t).split(" ").slice(1).join(" ")}</span>
          <span className="flex-1" />
          <span className="num text-muted whitespace-nowrap">
            {fmtLen(len)}
            {s && s.distance_m > 0 && ` · ${isolate(`${(s.distance_m / 1000).toFixed(1)} km`)}`}
            {s && s.max_alt_m > 0 && ` · ${isolate(`↑${Math.round(s.max_alt_m)} m`)}`}
          </span>
        </div>
        <div className="flex items-center gap-1.5 min-w-0">
          <KindTag kind={f.kind} />
          <span className="num text-dim text-[10.5px] truncate" title={f.path}>
            {f.name}
          </span>
          <span className="flex-1" />
          <span className="num text-dim text-[10.5px]">{fmtSize(live !== undefined ? Math.max(f.size, live.bytes) : f.size)}</span>
        </div>
        <div className="flex items-center">
          <Actions f={f} compact />
        </div>
      </div>
    </div>
  );
}

function SettingsPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const status = useLogs((s) => s.status);
  const files = useLibrary((s) => s.files);
  const auto = useTools((s) => s.autoLogs);
  const ls = logSettings();
  const mode = recordMode({ ...ls, enabled: status?.enabled ?? ls.enabled });
  const used = (files ?? []).reduce((a, f) => a + f.size, 0);
  const free = status?.free_bytes ?? null;
  const row = (label: string, help: string, control: React.ReactNode) => (
    <div className="flex items-center gap-3 py-1.5">
      <div className="flex-1 min-w-0">
        <div className="text-[12px] font-medium">{label}</div>
        <div className="text-[10.5px] text-dim">{help}</div>
      </div>
      {control}
    </div>
  );
  const onOff = (on: boolean, set: (v: boolean) => void) => (
    <div className="seg shrink-0">
      <button data-on={on} onClick={() => set(true)}>
        {t("common.on")}
      </button>
      <button data-on={!on} onClick={() => set(false)}>
        {t("common.off")}
      </button>
    </div>
  );
  return (
    <aside className="w-[calc(340px+var(--under-rail))] shrink-0 border-s border-line bg-panel overflow-y-auto px-3.5 pe-[calc(var(--under-rail)+0.875rem)] py-3 flex flex-col gap-1">
      <div className="flex items-center">
        <span className="text-[10.5px] font-semibold uppercase tracking-wider text-dim">{t("logLibrary.settingsTitle")}</span>
        <span className="flex-1" />
        <button className="btn btn-ghost h-6 w-6 p-0" onClick={onClose} title={t("common.close")}>
          <X size={13} />
        </button>
      </div>
      <div className="py-1.5">
        <div className="text-[12px] font-medium">{t("logs.telemetryLog")}</div>
        <div className="text-[10.5px] text-dim mb-1.5">{t("logLibrary.recordHelp")}</div>
        <div className="seg">
          {(["always", "armed", "off"] as const).map((m) => (
            <button key={m} data-on={mode === m} onClick={() => void configureLogging(forRecordMode(m))}>
              {t(`logs.record.${m}`)}
            </button>
          ))}
        </div>
      </div>
      {row(t("logs.afterFlight"), t("logs.afterFlightHelp"), onOff(ls.afterFlight, (v) => void configureLogging({ afterFlight: v })))}
      <div className="py-1.5">
        <div className="text-[12px] font-medium">{t("logs.maxAge")}</div>
        <div className="text-[10.5px] text-dim mb-1.5">{t("logs.maxAgeHelp")}</div>
        <div className="seg">
          {MAX_AGE_CHOICES.map((d) => (
            <button key={d} data-on={ls.maxAgeDays === d} onClick={() => void configureLogging({ maxAgeDays: d })}>
              {d ? t("logs.days", { count: d }) : t("logs.never")}
            </button>
          ))}
        </div>
      </div>
      {row(t("tools.logs.auto"), t("tools.logs.autoHelp"), onOff(auto, (v) => void setAutoLogs(v)))}
      {row(t("logs.csv"), t("logs.csvHelp"), onOff(ls.csv, (v) => void configureLogging({ csv: v })))}
      <div className="py-2 flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <span className="text-[12px] font-medium flex-1">{t("logs.folder")}</span>
          <button className="btn h-6 text-[11px]" onClick={() => void logsApi.openFolder().catch(() => {})}>
            <FolderOpen size={12} />
            {t("logLibrary.show")}
          </button>
          <button
            className="btn h-6 text-[11px]"
            onClick={async () => {
              const d = await logsApi.pickDir().catch(() => null);
              if (!d) return;
              // Recorded and downloaded logs go to the same folder.
              await configureLogging({ dir: d });
              if (inTauri) await setLogDir(d).catch(() => {});
              void refreshLibrary();
            }}
          >
            {t("logs.change")}
          </button>
        </div>
        <span className="num text-[10.5px] text-muted break-all">{status?.dir ?? "—"}</span>
        {free !== null && (
          <>
            <div className="h-1.5 rounded-full bg-raised overflow-hidden">
              <div className="h-full bg-primary" style={{ width: `${Math.min(100, Math.max(1, (used / Math.max(1, used + free)) * 100))}%` }} />
            </div>
            <span className="text-[10.5px] text-dim">{t("logLibrary.usage", { used: fmtBig(used), free: fmtBig(free) })}</span>
          </>
        )}
      </div>
    </aside>
  );
}
