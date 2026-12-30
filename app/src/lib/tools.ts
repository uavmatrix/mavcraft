// Bridge and store for the Tools view: MAVFTP, onboard logs, firmware,
// MAVLink inspector. Kept apart from core.ts so the tools stay one module.
import { invoke } from "./vehicleInvoke";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import i18n from "../i18n";
import { errorText } from "./actions";
import { goView } from "./calCancel";
import { inTauri, type Firmware } from "./core";
import { useApp } from "./store";
import { WINDOW } from "./popout";
import { isolate } from "./bidi";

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

/** The vehicle's logs, newest first. ArduPilot numbers its logs in order, but
 *  PX4 numbers them as it finds them on the card (not by date), so when every
 *  log has a date, the date decides. Pure. */
export function newestFirst(list: LogEntry[]): LogEntry[] {
  const dated = list.length > 0 && list.every((l) => l.time_utc > 0);
  return [...list].sort((a, b) => (dated ? b.time_utc - a.time_utc : 0) || b.id - a.id);
}

export interface MsgStat {
  /** Unique across groups: the group key and the message id. */
  key: string;
  id: number;
  name: string;
  count: number;
  hz: number;
  age_ms: number;
  fields: Record<string, unknown> | null;
}

/** Everything one sender sent on one link, or everything we sent on it (`out`). */
export interface MsgGroup {
  key: string;
  out: boolean;
  sysid: number;
  compid: number;
  /** Link URL, "replay" for a log being replayed. */
  link: string;
  /** autopilot, gcs, camera, gimbal, companion, adsb, remoteId, radio, … */
  kind: string;
  mav_type: string | null;
  autopilot: string | null;
  messages: MsgStat[];
}

export interface InspectorSnapshot {
  groups: MsgGroup[];
  /** The active vehicle (0 for none); its autopilot takes rate requests. */
  active_sysid: number;
  active_compid: number;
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
  /** Board target name the running firmware reports (ArduPilot banner). */
  board_name: string | null;
}

export interface BootloaderBoard {
  port: string;
  bl_rev: number;
  board_id: number;
  board_rev: number;
  flash_size: number;
  /** Board target name from the bootloader's USB product string. */
  usb_product: string | null;
}

export type Channel = "stable" | "beta" | "dev";

export interface FirmwareChoice {
  autopilot: "ardupilot" | "px4" | "inav";
  vehicle: string;
  platform: string;
  version: string;
  channel: Channel;
  url: string;
  board_id: number | null;
  git: string;
}

/** How well a firmware target fits the board, best first. */
export type Fit = "recommended" | "variant" | "sameId" | "other";
const FIT_RANK: Record<Fit, number> = { recommended: 0, variant: 1, sameId: 2, other: 3 };

/**
 * Many targets share one board id (id 9 covers fmuv2, fmuv3, Pixhawk1,
 * CubeBlack and more), so the id alone can't pick the build. The board
 * name the running firmware or the bootloader reports can: the target with
 * exactly that name is recommended, its variants (CubeOrange-bdshot) next,
 * then the other targets with the same id.
 */
export function boardFit(c: FirmwareChoice, boardId: number | null, names: string[]): Fit {
  const p = c.platform.toLowerCase();
  const sameId = boardId !== null && c.board_id === boardId;
  const ns = names.map((n) => n.toLowerCase());
  if (ns.includes(p) && (sameId || c.board_id === null)) return "recommended";
  if (sameId && ns.some((n) => p.startsWith(`${n}-`))) return "variant";
  return sameId ? "sameId" : "other";
}

/** Sort firmware choices by fit, keeping the list's own order otherwise. */
export function rankChoices(list: FirmwareChoice[], boardId: number | null, names: string[]): { c: FirmwareChoice; fit: Fit }[] {
  return list
    .map((c, i) => ({ c, fit: boardFit(c, boardId, names), i }))
    .sort((a, b) => FIT_RANK[a.fit] - FIT_RANK[b.fit] || a.i - b.i)
    .map(({ c, fit }) => ({ c, fit }));
}

/** The ArduPilot builds listed on the Firmware page, by vehicle. */
export const FW_VEHICLES = ["Copter", "Plane", "Rover", "Sub", "Heli", "AntennaTracker"] as const;
export type FwVehicle = (typeof FW_VEHICLES)[number];

/** The build that fits a connected vehicle, or null when its type has none in the list. */
export function fwVehicleOf(cls: string | null | undefined, mavType: number | undefined): FwVehicle | null {
  if (cls === "copter") return mavType === 4 ? "Heli" : "Copter"; // MAV_TYPE_HELICOPTER
  if (cls === "plane") return "Plane";
  if (cls === "rover" || cls === "boat") return "Rover";
  if (mavType === 5) return "AntennaTracker"; // MAV_TYPE_ANTENNA_TRACKER
  return cls === "sub" ? "Sub" : null;
}

/** Link kind from a link URL: firmware can only be installed over USB. */
export function linkIsUsb(url: string | null): boolean {
  return !!url && url.startsWith("serial:");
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
/** Install steps before and after the bootloader's own stages. */
export type FwPhase = "download" | "reboot" | "search" | "found" | "retry" | "reconnect";

/** The install as the user sees it, in order. */
export type InstallStep = "download" | "board" | "erase" | "program" | "verify" | "restart" | "reconnect";

export interface FwLive {
  phase: FwPhase | null;
  stage: FwStage | null;
  /** Downloading an official build (not a local file). */
  fromUrl: boolean;
  /** The vehicle is on a USB link, which is reconnected afterwards. */
  reconnect: boolean;
  finished: boolean;
}

/** Which install steps are done, running and still to come. */
export function installSteps(l: FwLive): { key: InstallStep; state: "todo" | "now" | "done" }[] {
  const keys: InstallStep[] = [
    ...(l.fromUrl ? (["download"] as const) : []),
    "board",
    "erase",
    "program",
    "verify",
    "restart",
    ...(l.reconnect ? (["reconnect"] as const) : []),
  ];
  const fromStage: Record<FwStage, InstallStep> = { erase: "erase", program: "program", verify: "verify", reboot: "restart" };
  const fromPhase: Record<FwPhase, InstallStep> = {
    download: "download",
    reboot: "board",
    search: "board",
    found: "board",
    retry: "board",
    reconnect: "reconnect",
  };
  const cur: InstallStep | null = l.finished ? null : l.phase === "reconnect" ? "reconnect" : l.stage ? fromStage[l.stage] : l.phase ? fromPhase[l.phase] : keys[0];
  const at = cur === null ? keys.length : Math.max(0, keys.indexOf(cur));
  return keys.map((key, i) => ({ key, state: i < at ? "done" : i === at ? "now" : "todo" }));
}

/** Errors the bootloader can't recover from by trying again. */
export const FW_FINAL = new Set(["fw_wrong_board", "fw_too_big", "fw_external_flash", "fw_bad_image", "fw_cancelled", "fw_armed"]);

export type ToolsEvent =
  | { type: "ftp"; op: "download" | "upload"; path: string; done: number; total: number }
  | { type: "log"; id: number; done: number; total: number }
  | { type: "logSaved"; id: number; path: string; auto: boolean; method: string }
  | { type: "logFailed"; id: number; code: string; detail: string | null; auto: boolean }
  | { type: "fwSearching" }
  | { type: "fwPhase"; phase: FwPhase; left_s: number | null; attempt: number | null; detail: string | null }
  | { type: "fwDownload"; done: number; total: number }
  | { type: "fw"; stage: FwStage; done: number; total: number };

/** One change to the files on the vehicle (`data`: the file's bytes). */
export type FileChange =
  | { op: "write"; path: string; data: number[] }
  | { op: "delete"; path: string }
  | { op: "mkdir"; path: string }
  | { op: "rename"; from: string; to: string };

export const tools = {
  ftpList: (path: string) => invoke<Listing>("ftp_list", { path }),
  ftpDownload: (path: string) => invoke<boolean>("ftp_download", { path }),
  ftpUpload: (dir: string) => invoke<string | null>("ftp_upload", { dir }),
  ftpRemove: (path: string, dir: boolean) => invoke<void>("ftp_remove", { path, dir }),
  ftpMkdir: (path: string) => invoke<void>("ftp_mkdir", { path }),
  ftpRename: (from: string, to: string) => invoke<void>("ftp_rename", { from, to }),
  /** A folder; refused while armed. */
  fileList: (path: string) => invoke<Listing>("vehicle_file_list", { path }),
  /** A small file's bytes; refused while armed or when it is larger than `max`. */
  fileRead: (path: string, max: number) => invoke<ArrayBuffer>("vehicle_file_read", { path, max }),
  /** What a plugin's file changes would do now: the size of the file each one replaces or deletes, and which file that is (its size and CRC). */
  filesCheck: (changes: FileChange[]) => invoke<{ replaces: number | null; seen: string | null }[]>("vehicle_files_check", { changes }),
  /** Make them, in order, up to the first that fails; none when a file isn't the one `seen` by the check. */
  filesApply: (changes: FileChange[], seen: (string | null)[]) => invoke<{ done: number; error: { code: string; detail: string | null } | null }>("vehicle_files_apply", { changes, seen }),
  ftpCancel: () => invoke<void>("ftp_cancel"),
  logList: () => invoke<LogEntry[]>("log_list"),
  logDownload: (ids: number[]) => invoke<string[]>("log_download", { ids }),
  logCancel: () => invoke<void>("log_cancel"),
  logEraseAll: () => invoke<void>("log_erase_all"),
  logSettings: (enabled?: boolean, dir?: string) => invoke<LogSettings>("log_settings", { enabled, dir }),
  logPickDir: () => invoke<string | null>("log_pick_dir"),
  reveal: (path: string) => invoke<void>("reveal", { path }),
  inspectorStart: () => invoke<void>("inspector_start"),
  inspectorSnapshot: (detail: string[]) => invoke<InspectorSnapshot | null>("inspector_snapshot", { detail }),
  inspectorStop: () => invoke<void>("inspector_stop"),
  boardInfo: () => invoke<VehicleBoard>("board_info"),
  setSafety: (on: boolean) => invoke<void>("set_safety", { on }),
  remoteLogStart: () => invoke<string>("remote_log_start"),
  remoteLogStop: () => invoke<RemoteLogStatus | null>("remote_log_stop"),
  remoteLogStatus: () => invoke<RemoteLogStatus>("remote_log_status"),
  forceCalSave: (accel: boolean, compass: boolean) => invoke<void>("force_cal_save", { accel, compass }),
  flashBootloader: () => invoke<void>("flash_bootloader"),
  fwList: (autopilot: "ardupilot" | "px4", boardId: number) => invoke<FirmwareChoice[]>("fw_list", { autopilot, boardId }),
  fwDetect: (waitS: number, passive = false) => invoke<BootloaderBoard>("fw_detect", { waitS, passive }),
  fwPickFile: () => invoke<[string, ImageInfo] | null>("fw_pick_file"),
  fwFlash: (src: { url?: string; file?: string; waitS?: number }) => invoke<ImageInfo>("fw_flash", src),
  fwCancel: () => invoke<void>("fw_cancel"),
  vehicleFirmware: () => invoke<Firmware | null>("vehicle_firmware"),
};

export const TOOLS_PAGES = ["files", "logs", "review", "logbook", "scripts", "firmware", "radio", "doctor", "inspector", "shell", "vehicle", "applog"] as const;
export type ToolsPage = (typeof TOOLS_PAGES)[number];

interface Progress {
  done: number;
  total: number;
}

export interface ToolsStore {
  page: ToolsPage;
  /** A popped-out Logs window: Logs, or Review of a log opened there. Never forwarded to the main window. */
  logsWindowPage: "logs" | "review";
  /** Current MAVFTP transfer. */
  ftp: (Progress & { op: string; path: string }) | null;
  /** Per-log download progress and results. */
  logs: Record<number, Progress & { path?: string; error?: string; gone?: boolean }>;
  /** The vehicle (system id) `logs` belongs to: log ids are per vehicle. */
  logsOwner: number | null;
  autoLogs: boolean;
  fwSearching: boolean;
  fwDownload: Progress | null;
  fw: (Progress & { stage: FwStage }) | null;
  fwPhase: { phase: FwPhase; left_s: number | null } | null;
  /** The last retry: attempt number and what went wrong before it. */
  fwRetry: { attempt: number; detail: string } | null;
  /** The connected vehicle's board, kept between visits to the page, by its link and system id. */
  /** The build type to show on the Firmware page, set by the page that sent the user there. Taken once. */
  fwWant: FwVehicle | null;
  fwVehicle: { link: string; info: VehicleBoard } | null;
  set: (p: Partial<ToolsStore>) => void;
}

const AUTO_KEY = "mavcraft.tools.autoLogs";
const DIR_KEY = "mavcraft.tools.logDir";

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
  logsWindowPage: "logs",
  ftp: null,
  logs: {},
  logsOwner: null,
  autoLogs: load(AUTO_KEY) === "1",
  fwSearching: false,
  fwDownload: null,
  fw: null,
  fwPhase: null,
  fwRetry: null,
  fwWant: null,
  fwVehicle: null,
  set: (p) => set(p),
}));

/** This window is a popped-out Logs page: a log opened here is reviewed here, not in the main window. */
export const LOGS_WINDOW = WINDOW.kind === "page" && WINDOW.page === "tools:logs";

/** Open the Tools view on a page (palette, drawers). False when a calibration in Setup is kept instead. */
export async function openTools(page: ToolsPage): Promise<boolean> {
  if (LOGS_WINDOW && (page === "logs" || page === "review")) {
    useTools.getState().set({ logsWindowPage: page });
    return true;
  }
  useTools.getState().set({ page });
  if (!(await goView("tools"))) return false;
  useApp.getState().closeUnpinnedDrawers();
  return true;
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

const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });

let started = false;

/** Listen for tool progress and push saved settings to the core. Call once. */
export async function startToolsBridge() {
  if (started || !inTauri) return;
  started = true;
  const st = useTools.getState;
  await tools.logSettings(st().autoLogs, load(DIR_KEY) ?? "");
  await listen<ToolsEvent>("tools", ({ payload: e }) => {
    // An automatic download after a flight is the active vehicle's: its ids
    // replace another vehicle's marks. A download started on the Logs page
    // set its owner when it started.
    if ((e.type === "logSaved" || e.type === "logFailed") && e.auto) {
      const cur = useApp.getState().t?.sysid ?? null;
      if (st().logsOwner !== cur) st().set({ logsOwner: cur, logs: {} });
    } else if (e.type === "log" && st().logsOwner === null) {
      st().set({ logsOwner: useApp.getState().t?.sysid ?? null });
    }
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
        const gone = e.code === "log_gone";
        st().set({ logs: { ...st().logs, [e.id]: { done: 0, total: 0, error: msg, ...(gone ? { gone } : {}) } } });
        if (e.auto) useApp.getState().toast("error", t("tools.logs.autoFailed", { id: e.id, error: msg }));
        break;
      }
      case "fwSearching":
        st().set({ fwSearching: true });
        break;
      case "fwPhase":
        if (e.phase === "retry") st().set({ fwPhase: { phase: e.phase, left_s: null }, fw: null, fwRetry: { attempt: e.attempt ?? 2, detail: e.detail ?? "" } });
        else st().set({ fwPhase: { phase: e.phase, left_s: e.left_s }, ...(e.phase === "search" ? { fwSearching: true } : {}), ...(e.phase === "found" ? { fwSearching: false } : {}) });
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
  if (n < 1024) return isolate(`${n} B`);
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

/** The vehicle's DataFlash log streamed over MAVLink (core remote_log.rs). */
export interface RemoteLogStatus {
  active: boolean;
  path: string;
  sysid: number;
  blocks: number;
  bytes: number;
  missing: number;
  rate_bps: number;
  idle_ms: number | null;
  error: string | null;
}

/** Folders worth one click: ArduPilot's SD card, logs, scripts and virtual
 *  files; PX4's SD card and logs. Each autopilot gets only its own (ArduPilot's
 *  folders don't exist on PX4). PX4 keeps its SD card at /fs/microsd on a
 *  flight controller and at the root in SITL (`sdRoot`). Pure. */
export function fileShortcuts(firmware: string | null | undefined, sdRoot = "/fs/microsd"): { path: string; key: string }[] {
  const ardupilot = [
    { path: "/APM", key: "apm" },
    { path: "/APM/LOGS", key: "logs" },
    { path: "/APM/scripts", key: "scripts" },
    { path: "@SYS", key: "sys" },
  ];
  const px4 = [...(sdRoot === "/" ? [] : [{ path: sdRoot, key: "px4sd" }]), { path: joinPath(sdRoot, "log"), key: "logs" }];
  const rest = firmware === "ardupilot" ? ardupilot : firmware === "px4" ? px4 : [...ardupilot, { path: "/fs/microsd", key: "px4sd" }];
  return [{ path: "/", key: "root" }, ...rest];
}

/** Where a PX4 vehicle keeps its SD card, from its root listing: SITL has the log folder at the root. */
export function px4SdRoot(rootEntries: DirEntry[]): string {
  return rootEntries.some((e) => e.dir && e.name === "log") && !rootEntries.some((e) => e.dir && e.name === "fs") ? "/" : "/fs/microsd";
}
