// App updates from the UAVmatrix Store. Quiet by design: people open the app
// to fly. A found update shows a small dialog once per launch (never while
// armed, "Do not show again" per version) and a label under the version in
// the left rail. Nothing downloads or installs unless the user asks, and the
// core refuses to install while the vehicle is armed.
import { create } from "zustand";
import { core, inTauri, type UpdateInfo } from "./core";
import { errorText } from "./actions";
import { useApp } from "./store";
import { useFleet } from "./fleet";
import { useLogs } from "./logs";
import { isMobile } from "./platform";

export type UpdatePhase = "idle" | "checking" | "available" | "downloading" | "ready" | "installing" | "error";

interface UpdateState {
  supported: boolean;
  phase: UpdatePhase;
  info: UpdateInfo | null;
  /** Download progress 0..1, or null when the size is unknown. */
  progress: number | null;
  error: string | null;
  /** Time of the last successful check, ms. */
  checkedAt: number | null;
  /** Version whose "new version available" notice the user closed. */
  noticeDismissed: string | null;
}

export const useUpdates = create<UpdateState>(() => ({
  supported: false,
  phase: "idle",
  info: null,
  progress: null,
  error: null,
  checkedAt: null,
  noticeDismissed: readDismissed(),
}));

const DISMISSED_KEY = "mavcraft.updateNoticeDismissed";

function readDismissed(): string | null {
  try {
    return localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

/** Close the "new version available" notice for this version; a newer one shows it again. */
export function dismissUpdateNotice(): void {
  const v = useUpdates.getState().info?.version ?? null;
  useUpdates.setState({ noticeDismissed: v });
  try {
    if (v) localStorage.setItem(DISMISSED_KEY, v);
  } catch {
    /* private mode: forget on restart */
  }
}

const set = useUpdates.setState;

/** Bumped on a channel change, so results from the old channel are dropped. */
let generation = 0;

/** First check shortly after start (once the UI is up), then every six hours. */
export const FIRST_CHECK_MS = 5_000;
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
  const gen = generation;
  set({ phase: "checking", error: null });
  try {
    const info = await core.updateCheck(useApp.getState().settings.updateChannel);
    if (gen !== generation) return;
    set({ info, phase: info ? "available" : "idle", checkedAt: Date.now() });
  } catch (e) {
    if (gen !== generation) return;
    // A failed check never counts as "up to date".
    set({ phase: manual ? "error" : s.info ? "available" : "idle", error: manual ? errorText(e) : null, checkedAt: null });
  }
}

/**
 * Download the found update; it then installs when the app quits, or on "Restart now".
 * Phone/tablet: the core opens the Store's APK in the browser and Android offers to
 * install it, so the phase stays "available".
 */
export async function downloadUpdate(): Promise<void> {
  if (useUpdates.getState().phase !== "available") return;
  if (isMobile) {
    try {
      await core.updateDownload(() => {});
      set({ error: null });
    } catch (e) {
      set({ error: errorText(e) });
    }
    return;
  }
  const gen = generation;
  set({ phase: "downloading", progress: 0, error: null });
  try {
    await core.updateDownload(({ done, total }) => gen === generation && set({ progress: total ? done / total : null }));
    if (gen === generation) set({ phase: "ready", progress: 1 });
  } catch (e) {
    if (gen === generation) set({ phase: "available", progress: null, error: errorText(e) });
  }
}

/**
 * No update now: a live vehicle is armed, the one in use or another of the
 * fleet, and installing restarts the app. Same rule as the core: a replayed
 * log showing an armed vehicle doesn't count.
 */
export function updateBlocked(app: { connected: boolean; t: { armed: boolean } | null }, fleet: { armed: boolean }[], replaying: boolean): boolean {
  return !replaying && ((app.connected && !!app.t?.armed) || fleet.some((v) => v.armed));
}

export function useUpdateBlocked(): boolean {
  const replaying = useLogs((s) => !!s.replay);
  const fleet = useFleet((f) => f.vehicles.some((v) => v.armed));
  return useApp((s) => updateBlocked(s, [{ armed: fleet }], replaying));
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

/**
 * Switch update channel: forget the old channel's offer and check the new one
 * now. The core drops a download from the old channel on that check.
 */
export async function setUpdateChannel(channel: "stable" | "beta"): Promise<void> {
  if (useApp.getState().settings.updateChannel === channel) return;
  useApp.getState().setSettings({ updateChannel: channel });
  generation++;
  set({ phase: "idle", info: null, progress: null, error: null, checkedAt: null });
  await checkForUpdate(true);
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
