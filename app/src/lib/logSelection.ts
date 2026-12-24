// Working with several logs on the Logs page: which are ticked, the quick
// picks, deleting with Undo, the Keep mark, and what a size or age limit
// would delete. The page is views/tools/LogsHome.tsx, the strip and dialog
// views/tools/LogSelection.tsx.
import { create } from "zustand";
import i18n from "../i18n";
import type { CoreError } from "./core";
import { errorText } from "./actions";
import { isBench, libraryApi, refreshLibrary, useLibrary, type DeletedLogs, type LeftLog, type LibraryFile, type LogSummary } from "./logLibrary";
import { useApp } from "./store";

export const GB = 1024 ** 3;

type Summaries = Record<string, LogSummary | null | false>;

/** Space a log takes, with its operator log and CSV. */
export const logBytes = (f: Pick<LibraryFile, "size" | "side_bytes">) => f.size + (f.side_bytes ?? 0);
export const totalBytes = (files: Pick<LibraryFile, "size" | "side_bytes">[]) => files.reduce((a, f) => a + logBytes(f), 0);

// ---------------------------------------------------------------- quick picks

export type QuickPick = "all" | "bench" | "short" | "old";
export const QUICK_PICKS: QuickPick[] = ["all", "bench", "short", "old"];
const SHORT_S = 60;
const OLD_DAYS = 30;

/** The pick can't be decided for this log until its summary is read. */
export function needsSummary(f: LibraryFile, s: LogSummary | null | false | undefined, pick: QuickPick): boolean {
  if (s !== undefined && s !== null) return false;
  // A tlog's length is in the list already; whether it armed isn't.
  return pick === "bench" ? f.kind === "tlog" : pick === "short" ? f.kind !== "tlog" : false;
}

/** Quick picks leave out kept logs, except All. A log that can't be read is never "not armed". */
export function matchesPick(f: LibraryFile, s: LogSummary | null | false | undefined, pick: QuickPick, now = Date.now()): boolean {
  if (pick === "all") return true;
  if (f.kept) return false;
  if (pick === "bench") return isBench(f, s);
  if (pick === "old") return f.start_us / 1000 < now - OLD_DAYS * 86_400_000;
  const len = f.kind === "tlog" ? f.duration_s : s ? s.duration_s : Infinity;
  return len < SHORT_S;
}

/** The paths from `a` to `b` in list order, both included; just `b` when `a` isn't listed. */
export function pathRange(files: Pick<LibraryFile, "path">[], a: string | null, b: string): string[] {
  const j = files.findIndex((f) => f.path === b);
  const i = a === null ? -1 : files.findIndex((f) => f.path === a);
  if (j < 0) return [];
  if (i < 0) return [b];
  return files.slice(Math.min(i, j), Math.max(i, j) + 1).map((f) => f.path);
}

/** Flights among logs about to be deleted, and how many aren't read yet. */
export function flightsIn(files: LibraryFile[], summaries: Summaries): { flights: LibraryFile[]; armed_s: number; unread: number } {
  const flights: LibraryFile[] = [];
  let armed_s = 0;
  let unread = 0;
  for (const f of files) {
    const s = summaries[f.path];
    if (s === undefined || s === null) unread++;
    else if (s && s.flight_s > 0) {
      flights.push(f);
      armed_s += s.flight_s;
    }
  }
  return { flights, armed_s, unread };
}

// ---------------------------------------------------------------- limits

/** What the core would delete at once for these limits (storage.rs prune_size, live.rs prune_old). */
export function limitWouldDelete(files: LibraryFile[], limit: { days?: number; gb?: number }, recording: string | null, now = Date.now()): LibraryFile[] {
  const recorded = files.filter((f) => f.kind === "tlog" && !f.kept);
  const mayGo = recorded.filter((f) => f.path !== recording).sort((a, b) => a.modified_us - b.modified_us);
  if (limit.days) return mayGo.filter((f) => f.modified_us / 1000 < now - limit.days! * 86_400_000);
  if (!limit.gb) return [];
  let total = totalBytes(recorded);
  const out: LibraryFile[] = [];
  // The newest finished log always stays.
  for (const f of mayGo.slice(0, -1)) {
    if (total <= limit.gb * GB) break;
    total -= logBytes(f);
    out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------- selection

/** How long Undo is offered. The core keeps the files a little longer. */
export const UNDO_MS = 30_000;

interface SelectionStore {
  ticked: ReadonlySet<string>;
  /** Where a Shift-click range starts. */
  anchor: string | null;
  /** A quick pick waiting for summaries. */
  picking: QuickPick | null;
  /** Logs the delete question is about. */
  asking: string[] | null;
  /** The last delete, while it can be undone. */
  undo: DeletedLogs | null;
}

export const useLogSelection = create<SelectionStore>(() => ({ ticked: new Set(), anchor: null, picking: null, asking: null, undo: null }));

const setTicked = (ticked: ReadonlySet<string>, anchor?: string | null) =>
  useLogSelection.setState((s) => ({ ticked, anchor: anchor === undefined ? s.anchor : anchor }));

export const clearTicks = () => useLogSelection.setState({ ticked: new Set(), anchor: null, picking: null });

/** Tick or untick these logs. */
export function tick(paths: string[], on: boolean, anchor?: string) {
  const next = new Set(useLogSelection.getState().ticked);
  for (const p of paths) {
    if (on) next.add(p);
    else next.delete(p);
  }
  setTicked(next, anchor);
}

/** A click on a log's box: with Shift, tick everything from the last one clicked to here. */
export function tickClick(listed: LibraryFile[], path: string, shift: boolean) {
  const s = useLogSelection.getState();
  if (shift && s.anchor !== null) tick(pathRange(listed, s.anchor, path), true);
  else tick([path], !s.ticked.has(path), path);
}

// ---------------------------------------------------------------- actions

const fail = (e: unknown) => useApp.getState().toast("error", errorText(e as CoreError));

function leftReason(l: LeftLog): string {
  if (l.reason === "failed") return l.detail ?? "";
  return i18n.t(l.reason === "recording" ? "logLibrary.leftRecording" : "logLibrary.leftKept");
}

let undoTimer: ReturnType<typeof setTimeout> | undefined;

export async function deleteLogs(paths: string[]) {
  if (!paths.length) return;
  try {
    const r = await libraryApi.remove(paths);
    if (r.deleted > 0) {
      clearTimeout(undoTimer);
      useLogSelection.setState({ undo: r });
      undoTimer = setTimeout(() => useLogSelection.setState({ undo: null }), UNDO_MS);
      // Also what stayed (kept logs, flights left out): ticks left behind would go with the next delete.
      clearTicks();
      const gone = new Set(paths.filter((p) => !r.left.some((l) => l.path === p)));
      const st = useLibrary.getState();
      st.set({ files: st.files?.filter((f) => !gone.has(f.path)) ?? null });
    }
    if (r.left.length) {
      const l = r.left[0];
      useApp.getState().toast("warn", i18n.t("logLibrary.notDeleted", { count: r.left.length, name: l.path.split(/[\\/]/).pop(), reason: leftReason(l) }));
    }
  } catch (e) {
    fail(e);
  }
  void refreshLibrary();
}

export async function undoDelete() {
  const u = useLogSelection.getState().undo;
  if (!u) return;
  clearTimeout(undoTimer);
  useLogSelection.setState({ undo: null });
  try {
    const n = await libraryApi.undelete(u.batch);
    useApp.getState().toast("ok", i18n.t("logLibrary.restored", { count: n }));
  } catch (e) {
    fail(e);
  }
  void refreshLibrary();
}

export async function keepLogs(paths: string[], keep: boolean) {
  try {
    await libraryApi.keep(paths, keep);
    const st = useLibrary.getState();
    const set = new Set(paths);
    st.set({ files: st.files?.map((f) => (set.has(f.path) ? { ...f, kept: keep } : f)) ?? null });
  } catch (e) {
    fail(e);
  }
  void refreshLibrary();
}
