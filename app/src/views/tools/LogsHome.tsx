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
  HardDrive,
  LockKeyhole,
  LockKeyholeOpen,
  X,
} from "lucide-react";
import { isPhone } from "../../lib/platform";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { inTauri } from "../../lib/core";
import { showsFolders } from "../../lib/device";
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
import { changeLogFolder, configureLogging, fmtSize, forRecordMode, logSettings, logsApi, MAX_AGE_CHOICES, openReplay, recordMode, setLogLimit, SIZE_CHOICES, useLogs } from "../../lib/logs";
import { clearTicks, GB, keepLogs, tick, tickClick, totalBytes, useLogSelection } from "../../lib/logSelection";
import { DISK_ERROR, DISK_WARN, formatBytes } from "../../lib/tabState";
import { DeleteDialog, GroupTick, PickMenu, SelectButton, SelectionStrip, Tick, useQuickPick } from "./LogSelection";
import { useApp } from "../../lib/store";
import { setAutoLogs, setLogDir, useTools } from "../../lib/tools";
import { useHasVehicle } from "./common";
import { VehicleLogs } from "./LogsPage";
import { DroneIcon } from "./logIcons";
import { isolate } from "../../lib/bidi";

const LOG_FILE = /\.(bin|ulg|tlog)$/i;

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
  const [hideBench, setHideBench] = useState(true);
  const rec = useRecording();

  // Ticks belong to this visit of the page.
  useEffect(() => clearTicks, []);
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
  // The log being recorded hasn't flown yet, but it isn't a bench session either.
  const bench = useMemo(
    () => (view === "cards" && rec.known ? shown.filter((f) => f.path !== rec.path && isBench(f, summaries[f.path])) : []),
    [view, shown, summaries, rec.known, rec.path],
  );
  const picking = useLogSelection((s) => s.picking);
  // Picking logs that never armed among the cards has to show them.
  useEffect(() => {
    if (picking) setHideBench(false);
  }, [picking]);
  const listed = useMemo(() => (hideBench && bench.length ? shown.filter((f) => !bench.includes(f)) : shown), [hideBench, bench, shown]);
  // What can be ticked: only logs on screen, never the one being recorded. A
  // log that a search or filter hides isn't part of the selection.
  const pickable = useMemo(() => (rec.known && filter !== "vehicle" ? listed.filter((f) => f.path !== rec.path) : []), [listed, rec.known, rec.path, filter]);
  const ticked = useLogSelection((s) => s.ticked);
  const picked = useMemo(() => pickable.filter((f) => ticked.has(f.path)), [pickable, ticked]);
  const undo = useLogSelection((s) => s.undo);
  const progress = useQuickPick(pickable, rec.known && files !== null);
  const onKey = (e: React.KeyboardEvent) => {
    if (filter === "vehicle") return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      tick(pickable.map((f) => f.path), true);
    } else if (e.key === "Escape" && ticked.size) {
      clearTicks();
    } else if (e.key === "Delete" && picked.some((f) => !f.kept)) {
      useLogSelection.setState({ asking: picked.map((f) => f.path) });
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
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
        {showsFolders && (
          <button className="btn btn-ghost h-7 shrink-0" onClick={() => void logsApi.openFolder().catch(() => {})}>
            <FolderOpen size={13} />
            {t("logLibrary.showFolder")}
          </button>
        )}
        <button className="btn h-7 shrink-0" data-on={settingsOpen} onClick={() => setPrefs({ settingsOpen: !settingsOpen })}>
          <Settings2 size={13} />
          {t("logLibrary.recording")}
        </button>
      </div>
      {filter !== "vehicle" && (picked.length > 0 || progress || undo) ? <SelectionStrip picked={picked} progress={progress} /> : <RecordingStrip files={filter === "vehicle" ? null : files} />}
      {filter !== "vehicle" && files && <StorageNote files={files} />}
      <div className="flex-1 flex min-h-0">
        {/* Takes focus on a click, for Ctrl+A, Delete and Escape. */}
        <div className={`flex-1 min-w-0 overflow-y-auto outline-none ${settingsOpen ? "" : "rail-pad"}`} tabIndex={-1} onKeyDown={onKey}>
          {filter === "vehicle" ? (
            <VehicleLogs />
          ) : files === null ? (
            <p className="p-4 text-[12px] text-dim flex items-center gap-2">{loading && <Loader2 size={13} className="animate-spin" />}</p>
          ) : shown.length === 0 ? (
            <EmptyLibrary searching={!!q} />
          ) : view === "cards" ? (
            <Cards files={listed} pickable={pickable} bench={bench.length} hideBench={hideBench} setHideBench={setHideBench} />
          ) : (
            <Table files={shown} pickable={pickable} />
          )}
        </div>
        {settingsOpen && <SettingsPanel onClose={() => setPrefs({ settingsOpen: false })} />}
      </div>
      <DeleteDialog recording={rec.path} />
    </div>
  );
}

/** A quiet line once the logs take a lot of space, or the disk is nearly full. */
function StorageNote({ files }: { files: LibraryFile[] }) {
  const { t } = useTranslation();
  const noteGB = useLibraryPrefs((s) => s.noteGB);
  const free = useLogs((s) => s.status?.free_bytes ?? null);
  const used = totalBytes(files);
  const low = free !== null && free < DISK_WARN;
  if (!low && !(noteGB > 0 && used > noteGB * GB)) return null;
  const full = low && free < DISK_ERROR;
  return (
    <div className={`flex items-center gap-2 min-h-8 px-3 rail-pad-3 border-b border-line text-[11.5px] shrink-0 ${full ? "bg-bad/10" : "bg-warn/8"}`} data-testid="storage-note">
      <HardDrive size={12} className={`shrink-0 ${full ? "text-bad" : "text-warn"}`} />
      <span className="min-w-0">
        {low ? t("logLibrary.storageLow", { free: formatBytes(free) }) : free === null ? t("logLibrary.storageUsed", { used: formatBytes(used) }) : t("logLibrary.usage", { used: formatBytes(used), free: formatBytes(free) })}
      </span>
      <span className="flex-1" />
      <PickMenu label={t("logLibrary.cleanUp")} primary />
      {!low && (
        <button className="btn btn-ghost h-6 px-2 text-[11px] whitespace-nowrap" onClick={() => useLibraryPrefs.getState().set({ settingsOpen: true })}>
          {t("logLibrary.changeNote")}
        </button>
      )}
    </div>
  );
}

function RecordingStrip({ files }: { files: LibraryFile[] | null }) {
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
      {files && files.length > 0 && (
        <>
          <span className="num text-dim whitespace-nowrap">{t("logLibrary.total", { count: files.length, size: formatBytes(totalBytes(files)) })}</span>
          <SelectButton />
        </>
      )}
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

function Actions({ f, compact, live }: { f: LibraryFile; compact?: boolean; live?: boolean }) {
  const { t } = useTranslation();
  const [menu, setMenu] = useState(false);
  const toast = useApp((s) => s.toast);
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
      {showsFolders && (
        <button className="btn btn-ghost h-[22px] w-[22px] p-0" title={t("logLibrary.showInFolder")} onClick={() => void logsApi.openFolder(f.path).catch(() => {})}>
          <FolderOpen size={12} />
        </button>
      )}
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
          <button
            className="w-full flex items-center gap-2 px-3 py-1.5 text-start hover:bg-raised"
            title={t("logLibrary.keepTip")}
            onClick={() => {
              setMenu(false);
              void keepLogs([f.path], !f.kept);
            }}
          >
            {f.kept ? <LockKeyholeOpen size={12} /> : <LockKeyhole size={12} />}
            {t(f.kept ? "logLibrary.unkeep" : "logLibrary.keep")}
          </button>
          <button
            className="w-full flex items-center gap-2 px-3 py-1.5 text-start hover:bg-raised disabled:opacity-50"
            disabled={f.kept || live}
            title={f.kept ? t("logLibrary.keptTip") : undefined}
            onClick={() => {
              setMenu(false);
              useLogSelection.setState({ asking: [f.path] });
            }}
          >
            <Trash2 size={12} />
            {t("logLibrary.delete")}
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

function KeptChip() {
  const { t } = useTranslation();
  return (
    <span className="inline-flex items-center gap-1 h-[18px] px-1.5 rounded bg-raised text-[10.5px] text-fg whitespace-nowrap" title={t("logLibrary.keptTip")}>
      <LockKeyhole size={10} />
      {t("logLibrary.kept")}
    </span>
  );
}

/** Ctrl- and Shift-clicks on a row or card tick it, as in a file manager. */
function modifierTick(e: React.MouseEvent, pickable: LibraryFile[], path: string): boolean {
  if (!(e.shiftKey || e.ctrlKey || e.metaKey) || !pickable.some((f) => f.path === path)) return false;
  tickClick(pickable, path, e.shiftKey);
  return true;
}
/** Shift-click would mark the text in between. */
const noTextRange = (e: React.MouseEvent) => {
  if (e.shiftKey) e.preventDefault();
};

/** The last cell of a table row: its buttons. */
export function RowActions({ f, live, on }: { f: LibraryFile; live: boolean; on: boolean }) {
  // Over the end of the tapped row, also where a small phone has to scroll to see all of it:
  // a column of their own would leave the vehicle's name no room.
  if (isPhone)
    return (
      <td className="sticky end-0 p-0">
        {on && (
          <span className="absolute inset-y-0 end-2 z-10 ps-2 flex items-center bg-panel">
            <Actions f={f} live={live} />
          </span>
        )}
      </td>
    );
  return (
    <td className="text-end pe-2">
      <span className={on ? "" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"}>
        <Actions f={f} live={live} />
      </span>
    </td>
  );
}

function Table({ files, pickable }: { files: LibraryFile[]; pickable: LibraryFile[] }) {
  const { t } = useTranslation();
  const visible = useWhenVisible();
  const summaries = useLibrary((s) => s.summaries);
  const rec = useRecording();
  const ticked = useLogSelection((s) => s.ticked);
  const [sel, setSel] = useState<string | null>(null);
  return (
    <table className="w-full text-[12px] whitespace-nowrap">
      <thead>
        <tr className="text-[10.5px] text-dim text-start border-b border-line">
          <th className="ps-1.5 w-7">
            <GroupTick files={pickable} label={t("logLibrary.pick.all")} />
          </th>
          <th className="font-normal text-start pe-2 py-1.5 w-14">{t("logLibrary.col.time")}</th>
          <th className="font-normal text-start pe-2 w-14">{t("logLibrary.col.type")}</th>
          <th className="font-normal text-start">{t("logLibrary.col.vehicle")}</th>
          <th className="font-normal text-end px-2 w-[70px]">{t("logLibrary.col.length")}</th>
          <th className="font-normal text-end px-2 w-[70px]">{t("logLibrary.col.armed")}</th>
          <th className="font-normal text-end px-2 w-[84px]">{t("logLibrary.col.size")}</th>
          <th className={`font-normal text-start px-2 ${isPhone ? "" : "w-[200px]"}`}>{t("logLibrary.col.notes")}</th>
          <th className={isPhone ? "w-0" : "w-[230px]"} />
        </tr>
      </thead>
      {byDay(files).map((g) => (
        <tbody key={g.day}>
          <tr>
            <td className="ps-1.5 h-6 bg-panel/50">
              <GroupTick files={g.files.filter((f) => f.path !== rec.path)} label={t("logLibrary.selectDay", { day: dayLabel(g.first) })} />
            </td>
            <td colSpan={8} className="h-6 bg-panel/50 text-[10.5px] text-dim font-semibold tracking-wide uppercase">
              {dayLabel(g.first)}
            </td>
          </tr>
          {g.files.map((f) => {
            const live = f.path === rec.path;
            const s = rec.known ? summaries[f.path] : undefined;
            const on = sel === f.path;
            const tickedHere = !live && ticked.has(f.path);
            // The summary of a log being written is of the part on disk when it was read.
            const len = live && rec.start ? (Date.now() * 1000 - rec.start) / 1e6 : s ? s.duration_s : f.duration_s;
            return (
              <tr
                key={f.path}
                ref={visible(f.path)}
                className={`group border-b border-line/40 h-[30px] cursor-default ${on || tickedHere ? "bg-primary-soft" : "hover:bg-raised/40"}`}
                onMouseDown={noTextRange}
                onClick={(e) => {
                  if (!modifierTick(e, pickable, f.path)) setSel(f.path);
                }}
                onDoubleClick={() => void review(f.path)}
              >
                <td className="ps-1.5">{!live && rec.known && <Tick on={tickedHere} label={t("logLibrary.selectLog", { name: f.name })} onTick={(shift) => tickClick(pickable, f.path, shift)} />}</td>
                <td className="pe-2 num text-muted">{fmtTimeOfDay(f.start_us)}</td>
                <td className="pe-2">
                  <KindTag kind={f.kind} />
                </td>
                <td className="max-w-0 w-full">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <VehicleIcon cls={s ? s.vehicle : undefined} />
                    {/* A phone has room for one of them: the name, or the file's where the log hasn't told it. */}
                    <span className={`font-medium truncate ${isPhone ? "" : "shrink-0 max-w-[45%]"}`}>{isPhone && !s ? f.name : vehicleName(f, s, t)}</span>
                    {!isPhone && (
                      <span className="num text-dim text-[10.5px] truncate" title={f.path}>
                        {f.name}
                      </span>
                    )}
                  </span>
                </td>
                <td className="num text-end px-2">{fmtLen(len)}</td>
                <td className={`num text-end px-2 ${s && s.flight_s > 0 ? "" : "text-dim"}`}>{s && s.flight_s > 0 ? fmtLen(s.flight_s) : s ? "—" : ""}</td>
                <td className="num text-end text-muted px-2">{fmtSize(live ? Math.max(f.size, rec.bytes) : f.size)}</td>
                <td className="px-2">
                  <span className="flex items-center gap-1">
                    {live && <RecordingChip />}
                    {f.kept && <KeptChip />}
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
                <RowActions f={f} live={live} on={on} />
                  </td>
                ) : (
                  <td className="text-end pe-2">
                    <span className={on ? "" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"}>
                      <Actions f={f} live={live} />
                    </span>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      ))}
      <tbody>
        <tr>
          <td colSpan={9} className="px-3 py-2.5 text-[11px] text-dim">
            {t("logLibrary.hint")} {t("logLibrary.hintSelect")}
          </td>
        </tr>
      </tbody>
    </table>
  );
}

function Cards({ files, pickable, bench, hideBench, setHideBench }: { files: LibraryFile[]; pickable: LibraryFile[]; bench: number; hideBench: boolean; setHideBench: (v: boolean) => void }) {
  const { t } = useTranslation();
  const visible = useWhenVisible();
  const summaries = useLibrary((s) => s.summaries);
  const ticked = useLogSelection((s) => s.ticked);
  const rec = useRecording();
  return (
    <div className="p-3 flex flex-col gap-3">
      {bench > 0 && (
        <label className="flex items-center gap-2 text-[11.5px] text-muted cursor-pointer w-fit">
          <input type="checkbox" className="accent-(--primary)" checked={hideBench} onChange={(e) => setHideBench(e.target.checked)} />
          {t("logLibrary.hideBench", { count: bench })}
        </label>
      )}
      {byDay(files).map((g) => (
        <section key={g.day} className="flex flex-col gap-2">
          <h4 className="flex items-center gap-1 -ms-1 text-[10.5px] text-dim font-semibold tracking-wide uppercase">
            <GroupTick files={g.files.filter((f) => f.path !== rec.path)} label={t("logLibrary.selectDay", { day: dayLabel(g.first) })} />
            {dayLabel(g.first)}
          </h4>
          <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))" }}>
            {g.files.map((f) => (
              <div key={f.path} ref={visible(f.path)} onMouseDown={noTextRange} onClick={(e) => void modifierTick(e, pickable, f.path)}>
                <Card
                  f={f}
                  s={rec.known ? summaries[f.path] : undefined}
                  live={f.path === rec.path ? rec : undefined}
                  ticked={f.path !== rec.path && ticked.has(f.path)}
                  onTick={rec.known && f.path !== rec.path ? (shift) => tickClick(pickable, f.path, shift) : undefined}
                />
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/** `live`: the log is being recorded (bytes written so far, start time). */
function Card({ f, s, live, ticked, onTick }: { f: LibraryFile; s: LogSummary | null | false | undefined; live?: { bytes: number; start: number }; ticked: boolean; onTick?: (shift: boolean) => void }) {
  const { t } = useTranslation();
  const d = s ? trackPath(s.track, 400, 120) : "";
  const len =
    live?.start ? (Date.now() * 1000 - live.start) / 1e6 : s && s.flight_s > 0 ? s.flight_s : s ? s.duration_s : f.duration_s;
  return (
    <div className={`rounded-lg border bg-panel flex flex-col ${ticked ? "border-primary ring-1 ring-primary" : "border-line"}`} onDoubleClick={() => void review(f.path)}>
      <div className="relative h-[120px] bg-[#18211d] rounded-t-lg overflow-hidden">
        {d ? (
          <svg viewBox="0 0 400 120" preserveAspectRatio="xMidYMid meet" className="absolute inset-0 w-full h-full">
            <path d={d} fill="none" stroke="var(--primary)" strokeWidth={1.8} strokeLinejoin="round" />
          </svg>
        ) : (
          <span className="absolute inset-0 flex items-center justify-center text-[11px] text-dim">
            {s === null || s === undefined ? <Loader2 size={13} className="animate-spin" /> : live !== undefined ? null : t("logLibrary.noTrack")}
          </span>
        )}
        <span className="absolute start-1.5 top-1 flex items-center gap-0.5">
          {onTick && <Tick on={ticked} label={t("logLibrary.selectLog", { name: f.name })} onTick={onTick} />}
          <span className="inline-flex items-center h-[18px] px-1.5 rounded bg-black/60 text-[10.5px] num text-fg">{fmtTimeOfDay(f.start_us)}</span>
        </span>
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
          <Actions f={f} compact live={live !== undefined} />
          <span className="flex-1" />
          {f.kept && <KeptChip />}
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
  const noteGB = useLibraryPrefs((s) => s.noteGB);
  const used = totalBytes(files ?? []);
  const sizes = (value: number, set: (gb: number) => void) => (
    <div className="seg">
      {SIZE_CHOICES.map((gb) => (
        <button key={gb} data-on={value === gb} onClick={() => set(gb)}>
          {gb ? isolate(`${gb} GB`) : t("common.off")}
        </button>
      ))}
    </div>
  );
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
            <button key={d} data-on={ls.maxAgeDays === d} onClick={() => void setLogLimit({ maxAgeDays: d })}>
              {d ? t("logs.days", { count: d }) : t("logs.never")}
            </button>
          ))}
        </div>
      </div>
      <div className="py-1.5">
        <div className="text-[12px] font-medium">{t("logs.maxTotal")}</div>
        <div className="text-[10.5px] text-dim mb-1.5">{t("logs.maxTotalHelp")}</div>
        {sizes(ls.maxTotalGB, (gb) => void setLogLimit({ maxTotalGB: gb }))}
      </div>
      <div className="py-1.5">
        <div className="text-[12px] font-medium">{t("logLibrary.noteAt")}</div>
        <div className="text-[10.5px] text-dim mb-1.5">{t("logLibrary.noteAtHelp")}</div>
        {sizes(noteGB, (gb) => useLibraryPrefs.getState().set({ noteGB: gb }))}
      </div>
      {row(t("tools.logs.auto"), t("tools.logs.autoHelp"), onOff(auto, (v) => void setAutoLogs(v)))}
      {row(t("logs.csv"), t("logs.csvHelp"), onOff(ls.csv, (v) => void configureLogging({ csv: v })))}
      <div className="py-2 flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <span className="text-[12px] font-medium flex-1">{t("logs.folder")}</span>
          {showsFolders && (
            <button className="btn h-6 text-[11px]" onClick={() => void logsApi.openFolder().catch(() => {})}>
              <FolderOpen size={12} />
              {t("logLibrary.show")}
            </button>
          )}
          <button
            className="btn h-6 text-[11px]"
            onClick={async () => {
              const d = await logsApi.pickDir().catch(() => null);
              if (!d) return;
              // Recorded and downloaded logs go to the same folder.
              if (!(await changeLogFolder(d))) return;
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
            <span className="text-[10.5px] text-dim">{t("logLibrary.usage", { used: formatBytes(used), free: formatBytes(free) })}</span>
          </>
        )}
      </div>
    </aside>
  );
}
