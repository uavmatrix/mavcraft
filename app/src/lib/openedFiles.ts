// Files opened with the app from the system (double-click in Explorer or
// Finder, "Open with"): logs open in Log review, missions in Plan. The core
// queues them (app/src-tauri/src/open_files.rs) and tells the main window,
// which drains the queue here; files opened before the UI was ready wait there.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import i18n from "../i18n";
import { useLogs } from "./logs";
import { anyArmedNow } from "./safety";
import { useApp } from "./store";

export type OpenedKind = "log" | "mission";

const LOGS = ["tlog", "bin", "ulg"];
const MISSIONS = ["plan", "waypoints"];

export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** What a file opens as, by its extension; null for anything else. */
export function openedKind(path: string): OpenedKind | null {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  if (dot < 1) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  if (LOGS.includes(ext)) return "log";
  if (MISSIONS.includes(ext)) return "mission";
  return null;
}

/**
 * What to do with a batch of opened files: the last log and the last mission
 * (opening several logs at once would only show the last one anyway).
 */
export function pickOpened(paths: string[]): { log: string | null; mission: string | null } {
  let log: string | null = null;
  let mission: string | null = null;
  for (const p of paths) {
    const k = openedKind(p);
    if (k === "log") log = p;
    else if (k === "mission") mission = p;
  }
  return { log, mission };
}

/** A mission file waiting for the Plan view to load it. */
export const usePendingPlan = create<{ path: string | null }>(() => ({ path: null }));

/**
 * While any vehicle (fleet ones too) is armed, the app never leaves the view
 * the pilot is on for a file opened outside it. A replayed log doesn't count.
 */
function flying(): boolean {
  return anyArmedNow() && !useLogs.getState().replay;
}

export async function handleOpened(paths: string[]) {
  const { log, mission } = pickOpened(paths);
  if (!log && !mission) return;
  const s = useApp.getState();
  if (flying()) {
    for (const p of [log, mission]) if (p) s.toast("warn", i18n.t("fileTypes.notWhileArmed", { name: baseName(p) }));
    return;
  }
  if (mission) {
    usePendingPlan.setState({ path: mission });
    if (!log) {
      s.set({ view: "plan" });
      s.closeUnpinnedDrawers();
    }
  }
  if (log) {
    const { reviewLog } = await import("./logLibrary");
    await reviewLog(log);
  }
}

let started = false;

/** Main window: open files handed to the app now and from now on. */
export async function startOpenedFiles() {
  if (started) return;
  started = true;
  // One drain at a time, in order: an older batch must not finish after a
  // newer one and take the view or Log review back.
  let queue: Promise<void> = Promise.resolve();
  const drain = () => {
    queue = queue.then(async () => {
      const paths = await invoke<string[]>("opened_files_take").catch(() => [] as string[]);
      if (paths.length) await handleOpened(paths).catch(() => {});
    });
    return queue;
  };
  await listen("opened-files", () => void drain());
  await drain();
}
