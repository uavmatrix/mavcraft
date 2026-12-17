// Never lose the HUD. When the HUD (or the main stream with the HUD over it)
// pops out into its own window, the main window hides its own copy. That is only
// safe while the window can be seen and answers, so:
// - each pop-out whose HUD is mounted sends a heartbeat to the main window; if it
//   stops (the window hung or its webview crashed), the HUD comes back in the
//   main window at once, with a message, and goes away again if beats resume;
// - a new window can take many seconds to start on a busy computer: the main
//   window keeps its own HUD until the new window's first beat, without a message;
// - a window that ends up on no monitor (one unplugged, or a restart on fewer
//   screens) is moved back onto the main monitor;
// - a closed window brings the HUD back through its "destroyed" event (lib/video.ts).
// The Rail's "HUD out" chip brings it back by hand.
import i18n from "../i18n";
import { useApp } from "./store";
import { workerClock } from "./workerClock";
import { HUD_LABEL, mainPanelOut, videoWindowLabel } from "./video";

export const HUD_ALIVE = "mavcraft://hud-alive";
/** A beat each second; a window this long without one counts as not answering. */
const BEAT_MS = 1000;
export const STALE_MS = 5000;
/** How much of a window must be on some monitor to count as visible (physical pixels). */
const MIN_VISIBLE = { w: 120, h: 60 };

/** Main window: when each HUD window was opened and last answered. */
const lastBeat = new Map<string, number>();
/** Main window: windows opened that haven't answered yet (still loading). */
const loading = new Set<string>();

/** Main window: a window that shows the HUD was opened. Until its first beat it
 *  is loading: the main window keeps the HUD meanwhile, and says nothing. */
export function noteHudWindow(label: string, now = Date.now()) {
  lastBeat.set(label, now);
  loading.add(label);
  setStale(label, true);
}

/** Main window: a HUD window closed. */
export function forgetHudWindow(label: string) {
  lastBeat.delete(label);
  loading.delete(label);
  setStale(label, false);
}

/** Main window: a heartbeat came in. */
export function hudBeat(label: string, now = Date.now()) {
  lastBeat.set(label, now);
  loading.delete(label);
  setStale(label, false);
}

function setStale(label: string, stale: boolean) {
  const s = useApp.getState();
  const list = s.hudStale ?? [];
  if (stale === list.includes(label)) return;
  s.set({ hudStale: stale ? [...list, label] : list.filter((l) => l !== label) });
}

/** The windows that hold the HUD now, by label. */
export function hudWindows(s = useApp.getState()): string[] {
  const out: string[] = [];
  if (s.hudDetached) out.push(HUD_LABEL);
  const url = s.settings.videoUrl;
  // Whether this window shows the HUD, ignoring whether it answers (that is what is checked).
  if (url && mainPanelOut({ ...s, hudStale: [] })) out.push(videoWindowLabel(url));
  return out;
}

/**
 * Main window: one check of the HUD windows. `minimized` says whether a window
 * is minimized (the user put it away; it is not checked then). Returns the labels
 * that just stopped answering.
 */
export function checkHudWindows(now: number, minimized: (label: string) => boolean): string[] {
  const s = useApp.getState();
  const lost: string[] = [];
  for (const label of hudWindows(s)) {
    if (minimized(label)) {
      lastBeat.set(label, now);
      continue;
    }
    // Still loading: the main window shows the HUD until its first beat.
    if (loading.has(label)) continue;
    const last = lastBeat.get(label);
    if (last === undefined) {
      lastBeat.set(label, now);
      continue;
    }
    if (now - last > STALE_MS && !(s.hudStale ?? []).includes(label)) {
      setStale(label, true);
      lost.push(label);
    }
  }
  return lost;
}

/** Whether a window at `pos` with `size` shows enough of itself on one of `monitors`. */
export function onSomeMonitor(
  pos: { x: number; y: number },
  size: { width: number; height: number },
  monitors: { position: { x: number; y: number }; size: { width: number; height: number } }[],
): boolean {
  return monitors.some((m) => {
    const w = Math.min(pos.x + size.width, m.position.x + m.size.width) - Math.max(pos.x, m.position.x);
    const h = Math.min(pos.y + size.height, m.position.y + m.size.height) - Math.max(pos.y, m.position.y);
    return w >= MIN_VISIBLE.w && h >= MIN_VISIBLE.h;
  });
}

/** Move a window that is on no monitor back to the middle of the main window's monitor (or the primary one). */
async function keepOnScreen(label: string) {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const { availableMonitors, currentMonitor, primaryMonitor, PhysicalPosition, PhysicalSize } = await import("@tauri-apps/api/window");
  const w = await WebviewWindow.getByLabel(label);
  if (!w) return;
  const [pos, size, monitors] = await Promise.all([w.outerPosition(), w.outerSize(), availableMonitors()]);
  if (!monitors.length || onSomeMonitor(pos, size, monitors)) return;
  const home = (await currentMonitor().catch(() => null)) ?? (await primaryMonitor().catch(() => null)) ?? monitors[0];
  const width = Math.min(size.width, Math.round(home.size.width * 0.8));
  const height = Math.min(size.height, Math.round(home.size.height * 0.8));
  if (width !== size.width || height !== size.height) await w.setSize(new PhysicalSize(width, height));
  await w.setPosition(new PhysicalPosition(home.position.x + Math.round((home.size.width - width) / 2), home.position.y + Math.round((home.size.height - height) / 2)));
}

/** Main window: listen for heartbeats and check the HUD windows every second. */
export async function startHudGuard() {
  const { listen } = await import("@tauri-apps/api/event");
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  await listen<string>(HUD_ALIVE, (e) => hudBeat(e.payload));
  let busy = false;
  workerClock(BEAT_MS, () => {
    if (busy) return;
    busy = true;
    void (async () => {
      const labels = hudWindows();
      const minimized = new Set<string>();
      for (const label of labels) {
        const w = await WebviewWindow.getByLabel(label).catch(() => null);
        // Asked of the app, not the window's page, so it answers even when that page hangs.
        if (w && (await w.isMinimized().catch(() => false))) minimized.add(label);
        await keepOnScreen(label).catch(() => {});
      }
      if (checkHudWindows(Date.now(), (l) => minimized.has(l)).length) useApp.getState().toast("warn", i18n.t("video.hudWindowLost"));
    })().finally(() => (busy = false));
  });
}

let holders = 0;
let stopBeat: (() => void) | null = null;

/**
 * A pop-out's HUD is on screen: tell the main window it is alive, from a worker
 * clock so a background window keeps beating. Held by the mounted HUD itself
 * (components/Hud.tsx), so beats stop when an error screen replaces it and the
 * main window takes the HUD back. Returns the release.
 */
export function holdHudHeartbeat(): () => void {
  holders++;
  if (holders === 1) {
    let stopped = false;
    let stopClock: (() => void) | null = null;
    stopBeat = () => {
      stopped = true;
      stopClock?.();
    };
    void (async () => {
      const { emitTo } = await import("@tauri-apps/api/event");
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      if (stopped) return;
      const label = getCurrentWindow().label;
      const beat = () => void emitTo("main", HUD_ALIVE, label).catch(() => {});
      beat();
      stopClock = workerClock(BEAT_MS, beat);
    })().catch(() => {});
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders--;
    if (holders === 0) {
      stopBeat?.();
      stopBeat = null;
    }
  };
}
