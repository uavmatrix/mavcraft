// App updates from the UAVmatrix Store. Quiet by design: people open the app
// to fly, so a found update only shows as a small label under the version in
// the left rail. Nothing downloads or installs unless the user asks, and the
// core refuses to install while the vehicle is armed.
import { create } from "zustand";
import { core, inTauri, type UpdateInfo } from "./core";
import { errorText } from "./actions";
import { useApp } from "./store";

export type UpdatePhase = "idle" | "checking" | "available" | "downloading" | "ready" | "installing" | "error";

interface UpdateState {
  supported: boolean;
  phase: UpdatePhase;
  info: UpdateInfo | null;
  /** Download progress 0..1, or null when the size is unknown. */
  progress: number | null;
  error: string | null;
  /** Time of the last finished check, ms. */
  checkedAt: number | null;
}

export const useUpdates = create<UpdateState>(() => ({
  supported: false,
  phase: "idle",
  info: null,
  progress: null,
  error: null,
  checkedAt: null,
}));

const set = useUpdates.setState;

/** First background check a minute after start, then every six hours. */
export const FIRST_CHECK_MS = 60_000;
export const CHECK_EVERY_MS = 6 * 3600_000;

/** True when an update may be offered now: background checks never interrupt one in progress. */
export function shouldCheck(phase: UpdatePhase): boolean {
  return phase === "idle" || phase === "error" || phase === "available";
}

/**
 * Look for an update. A background check (`manual` false) stays silent on
 * errors; a manual one shows them in the App drawer.
 */
export async function checkForUpdate(manual = false): Promise<void> {
  const s = useUpdates.getState();
  if (!s.supported || !shouldCheck(s.phase)) return;
  set({ phase: "checking", error: null });
  try {
    const info = await core.updateCheck(useApp.getState().settings.updateChannel);
    set({ info, phase: info ? "available" : "idle", checkedAt: Date.now() });
  } catch (e) {
    set({ phase: manual ? "error" : s.info ? "available" : "idle", error: manual ? errorText(e) : null, checkedAt: Date.now() });
  }
}

/** Download the found update; it then installs when the app quits, or on "Restart now". */
export async function downloadUpdate(): Promise<void> {
  if (useUpdates.getState().phase !== "available") return;
  set({ phase: "downloading", progress: 0, error: null });
  try {
    await core.updateDownload(({ done, total }) => set({ progress: total ? done / total : null }));
    set({ phase: "ready", progress: 1 });
  } catch (e) {
    set({ phase: "available", progress: null, error: errorText(e) });
  }
}

/** Install now and restart. The core refuses while armed. */
export async function installUpdateNow(): Promise<void> {
  if (useUpdates.getState().phase !== "ready") return;
  set({ phase: "installing", error: null });
  try {
    await core.updateInstallNow();
  } catch (e) {
    set({ phase: "ready", error: errorText(e) });
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;

/** Start background checks (main window only). */
export async function startUpdateChecks(): Promise<void> {
  if (!inTauri || timer) return;
  const supported = await core.updateSupported().catch(() => false);
  set({ supported });
  if (!supported) return;
  const tick = (delay: number) => {
    timer = setTimeout(() => {
      if (useApp.getState().settings.updateCheck) void checkForUpdate();
      tick(CHECK_EVERY_MS);
    }, delay);
  };
  tick(FIRST_CHECK_MS);
}
