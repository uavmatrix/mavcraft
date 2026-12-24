// The Logs page: every log on this computer (telemetry MavCraft recorded,
// onboard logs downloaded from vehicles), with a summary per log read lazily
// from the core (vehicle, flight time, path, report). The page itself is
// views/tools/LogsHome.tsx.
import { invoke } from "./vehicleInvoke";
import { create } from "zustand";
import i18n from "../i18n";
import { inTauri } from "./core";
import { definePrefs } from "./prefs";
import { mainOnly, WINDOW } from "./popout";
import { locale } from "./locale";

export type LogKind = "tlog" | "bin" | "ulg";
export type ReportStatus = "na" | "pass" | "warn" | "fail";

export interface LibraryFile {
  path: string;
  name: string;
  kind: LogKind;
  size: number;
  modified_us: number;
  start_us: number;
  duration_s: number;
  bookmarks: number;
  /** Marked to keep: never deleted automatically or with others. */
  kept: boolean;
  /** Bytes of its operator log and CSV. */
  side_bytes: number;
}

/** A log that wasn't deleted, and why. */
export interface LeftLog {
  path: string;
  reason: "recording" | "kept" | "failed";
  /** `failed`: what the system said. */
  detail?: string;
}

export interface DeletedLogs {
  /** Names the batch for `undelete`. */
  batch: string;
  deleted: number;
  bytes: number;
  left: LeftLog[];
}

export interface LogSummary {
  format: "dataflash" | "ulog" | "tlog";
  firmware: string;
  vehicle: string;
  duration_s: number;
  flight_s: number;
  start_utc_us: number | null;
  distance_m: number;
  max_alt_m: number;
  track: [number, number][];
  report: ReportStatus;
  worst: string | null;
}

export const libraryApi = {
  list: () => invoke<LibraryFile[]>("logs_library"),
  summary: (path: string) => invoke<LogSummary>("review_summary", { path }),
  /** Delete logs; `undelete` brings them back for a short while. */
  remove: (paths: string[]) => invoke<DeletedLogs>("logs_delete", { paths }),
  undelete: (batch: string) => invoke<number>("logs_undelete", { batch }),
  keep: (paths: string[], keep: boolean) => invoke<void>("logs_keep", { paths, keep }),
  /** Copy without location: positions moved out to sea, saved as <name>_anon.<ext>. */
  anonymize: (path: string) => invoke<AnonReport>("log_anonymize", { path }),
};

export interface AnonReport {
  path: string;
  /** Positions moved. */
  moved: number;
  /** Messages left out (RTK corrections, raw GNSS, undecodable frames). */
  dropped: number;
}

export type LibraryFilter = "all" | "recorded" | "downloaded" | "vehicle";

/** Remembered between runs: the view and filter the user picked, and when the page notes how much space logs take. */
export const useLibraryPrefs = definePrefs("logLibrary", {
  view: "table" as "table" | "cards",
  filter: "all" as LibraryFilter,
  settingsOpen: false,
  /** Say so on the page once all logs take more than this many GB; 0 never. */
  noteGB: 10,
});

interface LibraryStore {
  files: LibraryFile[] | null;
  loading: boolean;
  /** Summaries by path; `null` while reading, `false` when the log can't be read. */
  summaries: Record<string, LogSummary | null | false>;
  set: (p: Partial<LibraryStore>) => void;
}

export const useLibrary = create<LibraryStore>((set) => ({
  files: null,
  loading: false,
  summaries: {},
  set: (p) => set(p),
}));

export async function refreshLibrary() {
  if (!inTauri) return;
  const st = useLibrary.getState();
  st.set({ loading: true });
  try {
    const files = await libraryApi.list();
    // A file that changed (a log still being written) is summed up again.
    const cur = useLibrary.getState();
    const old = new Map((cur.files ?? []).map((f) => [f.path, f]));
    const keep: LibraryStore["summaries"] = {};
    const again: string[] = [];
    for (const f of files) {
      const o = old.get(f.path);
      if (!(f.path in cur.summaries)) continue;
      if (o && o.size === f.size && o.modified_us === f.modified_us) keep[f.path] = cur.summaries[f.path];
      // It was shown before, so read the new version.
      else again.push(f.path);
    }
    useLibrary.getState().set({ files, summaries: keep, loading: false });
    again.forEach(wantSummary);
  } catch {
    useLibrary.getState().set({ files: [], loading: false });
  }
}

// Summaries are read two at a time: a .bin can be 100+ MB.
const queue: string[] = [];
let running = 0;

/** The listed size and time of a file, to tell a summary of an older version. */
function version(path: string): string | null {
  const f = useLibrary.getState().files?.find((x) => x.path === path);
  return f ? `${f.size}:${f.modified_us}` : null;
}

/** Ask for the summary of `path` (once). */
export function wantSummary(path: string) {
  const st = useLibrary.getState();
  if (!inTauri || path in st.summaries || queue.includes(path)) return;
  queue.push(path);
  pump();
}

function pump() {
  while (running < 2 && queue.length) {
    const path = queue.shift()!;
    running++;
    const asked = version(path);
    useLibrary.getState().set({ summaries: { ...useLibrary.getState().summaries, [path]: null } });
    void libraryApi
      .summary(path)
      .then((s) => s, () => false as const)
      .then((s) => {
        running--;
        const cur = useLibrary.getState().summaries;
        if (version(path) === asked) {
          useLibrary.getState().set({ summaries: { ...cur, [path]: s } });
        } else if (cur[path] === null) {
          // The file changed while it was read: forget it so it is read again.
          const rest = { ...cur };
          delete rest[path];
          useLibrary.getState().set({ summaries: rest });
        }
        pump();
      });
  }
}

async function reviewHere(path: string) {
  const [{ openTools }, { openLog }] = await Promise.all([import("./tools"), import("./review")]);
  if (!(await openTools("review"))) return;
  await openLog(path);
}

const reviewInMain = mainOnly("reviewLog", reviewHere);

/**
 * Open a log in Review. A popped-out Logs page opens it in its own window
 * (lib/pageNav.ts); any other pop-out (the palette in the HUD window) asks the main window.
 */
export const reviewLog = (path: string) => (WINDOW.kind === "page" ? reviewHere(path) : reviewInMain(path));

export function matchesFilter(f: Pick<LibraryFile, "kind">, filter: LibraryFilter): boolean {
  if (filter === "recorded") return f.kind === "tlog";
  if (filter === "downloaded") return f.kind !== "tlog";
  return true;
}

export function matchesSearch(f: Pick<LibraryFile, "name">, s: LogSummary | null | false | undefined, q: string): boolean {
  const n = q.trim().toLowerCase();
  if (!n) return true;
  return [f.name, s ? s.firmware : "", s ? s.vehicle : ""].some((x) => x.toLowerCase().includes(n));
}

/** A tlog in which the vehicle never armed: a bench session. */
export function isBench(f: Pick<LibraryFile, "kind">, s: LogSummary | null | false | undefined): boolean {
  return f.kind === "tlog" && !!s && s.flight_s === 0;
}

/** Local calendar day of a time in µs, as a sortable key. */
export function dayKey(us: number): string {
  const d = new Date(us / 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "Today", "Yesterday" or "9 Dec" (with the year when it isn't this year). */
export function dayLabel(us: number, now = Date.now()): string {
  const key = dayKey(us);
  if (key === dayKey(now * 1000)) return i18n.t("logLibrary.today");
  if (key === dayKey((now - 86_400_000) * 1000)) return i18n.t("logLibrary.yesterday");
  const d = new Date(us / 1000);
  const year = d.getFullYear() !== new Date(now).getFullYear();
  return d.toLocaleDateString(locale(), { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) });
}

/** Files grouped by local day, newest day first (files keep their order). */
export function byDay<T extends { start_us: number }>(files: T[]): { day: string; first: number; files: T[] }[] {
  const out: { day: string; first: number; files: T[] }[] = [];
  for (const f of files) {
    const k = dayKey(f.start_us);
    const g = out.find((x) => x.day === k);
    if (g) g.files.push(f);
    else out.push({ day: k, first: f.start_us, files: [f] });
  }
  return out;
}

/** "18:42" or "1:05:03" from seconds. */
export function fmtLen(s: number): string {
  if (!(s > 0)) return "—";
  s = Math.round(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** Local "14:32". */
export function fmtTimeOfDay(us: number): string {
  const d = new Date(us / 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** SVG path of a track scaled into w×h (north up), or "" with fewer than 2 points. */
export function trackPath(track: [number, number][], w: number, h: number, pad = 6): string {
  if (track.length < 2) return "";
  const lat0 = track.reduce((a, p) => a + p[0], 0) / track.length;
  const k = Math.cos((lat0 * Math.PI) / 180);
  const xs = track.map((p) => p[1] * k);
  const ys = track.map((p) => p[0]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const span = Math.max(x1 - x0, y1 - y0, 1e-7);
  const sc = Math.min((w - 2 * pad) / Math.max(x1 - x0, span * 0.05), (h - 2 * pad) / Math.max(y1 - y0, span * 0.05));
  const ox = (w - (x1 - x0) * sc) / 2;
  const oy = (h - (y1 - y0) * sc) / 2;
  return xs.map((x, i) => `${i ? "L" : "M"}${(ox + (x - x0) * sc).toFixed(1)} ${(oy + (y1 - ys[i]) * sc).toFixed(1)}`).join("");
}
