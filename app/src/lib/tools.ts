// Bridge and store for the Tools view: MAVFTP, onboard logs, firmware,
// MAVLink inspector. Kept apart from core.ts so the tools stay one module.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import i18n from "../i18n";
import { errorText } from "./actions";
import { inTauri } from "./core";
import { useApp } from "./store";

export interface DirEntry {
  name: string;
  dir: boolean;
  size: number;
}

/** A folder listing; `problem` says why part of it is missing (an ArduPilot root without an SD card). */
export interface Listing {
  entries: DirEntry[];
  problem: string | null;
}

export interface LogEntry {
  id: number;
  size: number;
  /** Unix seconds, 0 when the vehicle had no GPS time. */
  time_utc: number;
}

export interface MsgStat {
  id: number;
  name: string;
  count: number;
  hz: number;
  age_ms: number;
  fields: Record<string, unknown> | null;
}

export interface VehicleBoard {
  board_id: number;
  board_version: number;
  version: string;
  version_type: number;
  git: string;
  vendor_id: number;
  product_id: number;
  uid: number;
}

export interface BootloaderBoard {
  port: string;
  bl_rev: number;
  board_id: number;
  board_rev: number;
  flash_size: number;
}

export type Channel = "stable" | "beta" | "dev";

export interface FirmwareChoice {
  autopilot: "ardupilot" | "px4";
  vehicle: string;
  platform: string;
  version: string;
  channel: Channel;
  url: string;
  board_id: number | null;
  git: string;
}

export interface ImageInfo {
  board_id: number;
  size: number;
  summary: string;
  version: string;
  git: string;
}

export interface LogSettings {
  enabled: boolean;
  dir: string;
  custom: boolean;
}

export type FwStage = "erase" | "program" | "verify" | "reboot";

export type ToolsEvent =
  | { type: "ftp"; op: "download" | "upload"; path: string; done: number; total: number }
  | { type: "log"; id: number; done: number; total: number }
  | { type: "logSaved"; id: number; path: string; auto: boolean; method: string }
  | { type: "logFailed"; id: number; code: string; detail: string | null; auto: boolean }
  | { type: "fwSearching" }
  | { type: "fwDownload"; done: number; total: number }
  | { type: "fw"; stage: FwStage; done: number; total: number };

export const tools = {
  ftpList: (path: string) => invoke<Listing>("ftp_list", { path }),
  ftpDownload: (path: string) => invoke<boolean>("ftp_download", { path }),
  ftpUpload: (dir: string) => invoke<string | null>("ftp_upload", { dir }),
  ftpRemove: (path: string, dir: boolean) => invoke<void>("ftp_remove", { path, dir }),
  ftpMkdir: (path: string) => invoke<void>("ftp_mkdir", { path }),
  ftpRename: (from: string, to: string) => invoke<void>("ftp_rename", { from, to }),
  ftpCancel: () => invoke<void>("ftp_cancel"),
  logList: () => invoke<LogEntry[]>("log_list"),
  logDownload: (ids: number[]) => invoke<string[]>("log_download", { ids }),
  logCancel: () => invoke<void>("log_cancel"),
  logEraseAll: () => invoke<void>("log_erase_all"),
  logSettings: (enabled?: boolean, dir?: string) => invoke<LogSettings>("log_settings", { enabled, dir }),
  logPickDir: () => invoke<string | null>("log_pick_dir"),
  reveal: (path: string) => invoke<void>("reveal", { path }),
  inspectorStart: () => invoke<void>("inspector_start"),
  inspectorSnapshot: (detail: number[]) => invoke<MsgStat[]>("inspector_snapshot", { detail }),
  inspectorStop: () => invoke<void>("inspector_stop"),
  boardInfo: () => invoke<VehicleBoard>("board_info"),
  setSafety: (on: boolean) => invoke<void>("set_safety", { on }),
  fwList: (autopilot: "ardupilot" | "px4", boardId: number) => invoke<FirmwareChoice[]>("fw_list", { autopilot, boardId }),
  fwDetect: (waitS: number) => invoke<BootloaderBoard>("fw_detect", { waitS }),
  fwPickFile: () => invoke<[string, ImageInfo] | null>("fw_pick_file"),
  fwFlash: (src: { url?: string; file?: string }) => invoke<ImageInfo>("fw_flash", src),
  fwCancel: () => invoke<void>("fw_cancel"),
  vehicleFirmware: () => invoke<"ardupilot" | "px4" | "generic" | null>("vehicle_firmware"),
};

export const TOOLS_PAGES = ["files", "logs", "firmware", "inspector", "vehicle"] as const;
export type ToolsPage = (typeof TOOLS_PAGES)[number];

interface Progress {
  done: number;
  total: number;
}

interface ToolsStore {
  page: ToolsPage;
  /** Current MAVFTP transfer. */
  ftp: (Progress & { op: string; path: string }) | null;
  /** Per-log download progress and results. */
  logs: Record<number, Progress & { path?: string; error?: string }>;
  autoLogs: boolean;
  fwSearching: boolean;
  fwDownload: Progress | null;
  fw: (Progress & { stage: FwStage }) | null;
  set: (p: Partial<ToolsStore>) => void;
}

const AUTO_KEY = "mavrix.tools.autoLogs";
const DIR_KEY = "mavrix.tools.logDir";

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function save(key: string, v: string) {
  try {
    localStorage.setItem(key, v);
  } catch {
    /* storage unavailable */
  }
}

export const useTools = create<ToolsStore>((set) => ({
  page: "files",
  ftp: null,
  logs: {},
  autoLogs: load(AUTO_KEY) === "1",
  fwSearching: false,
  fwDownload: null,
  fw: null,
  set: (p) => set(p),
}));

/** Open the Tools view on a page (palette, drawers). */
export function openTools(page: ToolsPage) {
  useTools.getState().set({ page });
  const s = useApp.getState();
  s.set({ view: "tools", drawer: s.drawerPinned ? s.drawer : null });
}

/** Turn download-after-landing on or off (remembered across restarts). */
export async function setAutoLogs(on: boolean) {
  save(AUTO_KEY, on ? "1" : "0");
  useTools.getState().set({ autoLogs: on });
  if (inTauri) await tools.logSettings(on);
}

export async function setLogDir(dir: string) {
  save(DIR_KEY, dir);
  return tools.logSettings(undefined, dir);
}

const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, o);

let started = false;

/** Listen for tool progress and push saved settings to the core. Call once. */
export async function startToolsBridge() {
  if (started || !inTauri) return;
  started = true;
  const st = useTools.getState;
  await tools.logSettings(st().autoLogs, load(DIR_KEY) ?? "");
  await listen<ToolsEvent>("tools", ({ payload: e }) => {
    switch (e.type) {
      case "ftp":
        st().set({ ftp: e.done >= e.total && e.total > 0 ? null : { op: e.op, path: e.path, done: e.done, total: e.total } });
        break;
      case "log":
        st().set({ logs: { ...st().logs, [e.id]: { done: e.done, total: e.total } } });
        break;
      case "logSaved":
        st().set({ logs: { ...st().logs, [e.id]: { done: 1, total: 1, path: e.path } } });
        if (e.auto) useApp.getState().toast("ok", t("tools.logs.autoSaved", { id: e.id }));
        break;
      case "logFailed": {
        const msg = errorText({ code: e.code, detail: e.detail });
        st().set({ logs: { ...st().logs, [e.id]: { done: 0, total: 0, error: msg } } });
        if (e.auto) useApp.getState().toast("error", t("tools.logs.autoFailed", { id: e.id, error: msg }));
        break;
      }
      case "fwSearching":
        st().set({ fwSearching: true });
        break;
      case "fwDownload":
        st().set({ fwDownload: { done: e.done, total: e.total } });
        break;
      case "fw":
        st().set({ fw: { stage: e.stage, done: e.done, total: e.total }, fwDownload: null });
        break;
    }
  });
}

/** 1536 -> "1.5 KB". */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** Join an FTP path and a name ("" and "/" are the root). */
export function joinPath(dir: string, name: string): string {
  const d = dir.replace(/\/+$/, "");
  // ArduPilot's built-in folders (@SYS, @PARAM) live beside the root, not in it.
  if (!d && name.startsWith("@")) return name;
  return `${d}/${name}`;
}

/** The parent of an FTP path ("/APM/LOGS" -> "/APM", "/APM" -> "/"). */
export function parentPath(path: string): string {
  const p = path.replace(/\/+$/, "");
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

/** Progress as 0..1 (0 when the total is unknown). */
export const frac = (p: { done: number; total: number } | null | undefined) => (p && p.total > 0 ? Math.min(1, p.done / p.total) : 0);
