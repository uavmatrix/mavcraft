// Wires the stores to lib/popout.ts, so every pop-out window works like the
// main window without wiring of its own:
//
// - main-window UI state a pop-out changes (open a drawer, go to a view or a
//   Setup/Tools page, filter parameters) is sent to the main window, which
//   opens it and comes to the front; the pop-out's own copy stays as it was.
//   A popped-out page keeps links to other pages in its own window
//   (lib/pageNav.ts);
// - `mainOnly` commands from pop-outs run in the main window;
// - alert toasts (low battery, link lost...) raised by the main window show
//   in every pop-out too, so a monitor with only the HUD still sees them;
// - which streams are being recorded is shared, so the video menu in any
//   window shows the right Record / Stop recording.
//
// Settings are shared through localStorage (see store.ts and prefs.ts).
import { startMessageLogSync } from "./messageLogSync";
import { startFleetPickSync } from "./fleetWindow";
import type { StoreApi } from "zustand";
import { goView } from "./calCancel";
import { useFleet } from "./fleet";
import { useMapTools } from "./mapTools";
import { keepInPageWindow } from "./pageNav";
import { parsePageKey, usePageWindows } from "./pageWindows";
import { focusMain, MAIN_UI, mainUiPatch, POPOUT, WINDOW, RUN_IN_MAIN, runMainCommand, sendToMain, type MainUi, type RunInMain } from "./popout";
import { useConfirm } from "./safety";
import { useApp, type AppStore, type DrawerId, type View } from "./store";
import { useTools, type ToolsStore } from "./tools";

/** UI state that only the main window shows. */
export const APP_UI_KEYS = ["view", "drawer", "appDrawer", "setupPage", "paramFilter"] as const satisfies readonly (keyof AppStore)[];
export const TOOLS_UI_KEYS = ["page"] as const satisfies readonly (keyof ToolsStore)[];

const TOAST = "mavcraft://alert-toast";
const RECORDING = "mavcraft://recording";
const RECORDING_HELLO = "mavcraft://recording-hello";

interface Forwarded<T> {
  name: string;
  store: StoreApi<T>;
  keys: readonly (keyof T)[];
}

/** Start forwarding every store's main-window UI state. */
const forwardAll = (send: (msg: MainUi) => void) => {
  forwardToMain({ name: "app", store: useApp, keys: APP_UI_KEYS }, send);
  forwardToMain({ name: "tools", store: useTools, keys: TOOLS_UI_KEYS }, send);
};

/**
 * Pop-out: send changes to `keys` to the main window and set this window's
 * copy back to null. Nothing in a pop-out shows these keys, and null means
 * any value set here is a change: going to the Fly view or Setup's first
 * page is sent too, and a toggle (openDrawer) always means "open" over there.
 * Changes in one task are sent together. Returns a stop function.
 */
export function forwardToMain<T extends object>(f: Forwarded<T>, send: (msg: MainUi) => void): () => void {
  const resetTo: Partial<T> = {};
  for (const k of f.keys) resetTo[k] = null as T[keyof T];
  f.store.setState(resetTo);
  let pending: Partial<T> | null = null;
  let resetting = false;
  return f.store.subscribe((next, prev) => {
    if (resetting) return;
    const patch = mainUiPatch(next, prev, f.keys);
    if (!patch) return;
    const first = !pending;
    pending = { ...pending, ...patch };
    resetting = true;
    f.store.setState(resetTo);
    resetting = false;
    if (first)
      queueMicrotask(() => {
        const p = pending;
        pending = null;
        if (p) send({ store: f.name, patch: p as Record<string, unknown> });
      });
  });
}

/** Main window: apply UI state a pop-out changed. */
export async function applyMainUi(msg: MainUi): Promise<boolean> {
  const p = msg.patch ?? {};
  if (msg.store === "tools") {
    if (typeof p.page === "string") useTools.getState().set({ page: p.page as ToolsStore["page"] });
    return true;
  }
  if (msg.store !== "app") return false;
  const s = useApp.getState();
  if (typeof p.setupPage === "string") s.set({ setupPage: p.setupPage });
  if (typeof p.paramFilter === "string") s.set({ paramFilter: p.paramFilter });
  const view = typeof p.view === "string" ? (p.view as View) : null;
  if (view && view !== s.view) {
    // As openSetup/openTools do: a page needs the room an unpinned drawer takes.
    if (!("drawer" in p) && !("appDrawer" in p)) s.closeUnpinnedDrawers();
    await goView(view);
  }
  for (const k of ["drawer", "appDrawer"] as const) {
    if (!(k in p)) continue;
    const d = p[k] as DrawerId | null;
    if (d) useApp.getState().showDrawer(d);
    else useApp.getState().set({ [k]: null });
  }
  return true;
}

/** Any menu, dialog or palette open in this window (Esc closes it before leaving full screen). */
export function overlayOpen(): boolean {
  const a = useApp.getState();
  const m = useMapTools.getState();
  const f = useFleet.getState();
  return !!(
    a.paletteOpen ||
    a.videoMenu ||
    a.hudEdit ||
    a.addCamera ||
    useConfirm.getState().pending ||
    m.menu ||
    m.coords ||
    m.poiAt ||
    m.measureFrom ||
    f.menu ||
    f.dialog ||
    usePageWindows.getState().menu
  );
}

let started = false;

/** Call once per window, in Tauri. */
export async function startWindowBridge() {
  if (started) return;
  started = true;
  const { emit, listen } = await import("@tauri-apps/api/event");
  if (POPOUT) {
    // A page window shows the pages its own page links to; the rest goes to the main window.
    // The Messages and Fleet windows have no pages of their own: everything they open goes to the main window.
    const page = WINDOW.kind === "page" ? parsePageKey(WINDOW.page) : null;
    // Single-panel windows (Messages, Fleet, telemetry) never turn into another page: everything goes to main.
    const home = page?.view === "messages" || page?.view === "fleet" || page?.view === "telemetry" ? null : page;
    forwardAll((msg) => {
      const rest = home ? keepInPageWindow(msg, home) : msg;
      if (rest) void sendToMain(MAIN_UI, rest);
    });
    await listen<SharedToast>(TOAST, (e) => {
      const { kind, text, ...o } = e.payload;
      // With its vehicle, matching text and severity, so silencing it here covers only that vehicle.
      useApp.getState().toast(kind, text, { source: "alert", sysid: o.sysid ?? null, ...(o.raw ? { raw: o.raw } : {}), ...(o.severity !== undefined ? { severity: o.severity } : {}), ...(o.alarm ? { alarm: true } : {}) });
    });
  } else {
    await listen<RunInMain>(RUN_IN_MAIN, (e) => void runMainCommand(e.payload).catch((err) => useApp.getState().toast("error", String(err))));
    await listen<MainUi>(MAIN_UI, (e) => void applyMainUi(e.payload).then(() => focusMain()));
  }
  await shareRecording(emit, listen);
  // The Messages panel popped out gets the main window's app messages and read mark.
  await startMessageLogSync(POPOUT);
  // The fleet selection and the vehicle the map follows are the same in the main, Fleet and map windows.
  await startFleetPickSync();
}

type SharedToast = { kind: "info" | "ok" | "warn" | "error"; text: string; raw?: string; sysid?: number | null; severity?: number; alarm?: boolean };

/** Main window: show an alert toast in every pop-out too. */
export function shareToast(kind: SharedToast["kind"], text: string, o: Omit<SharedToast, "kind" | "text"> = {}) {
  if (POPOUT || !started) return;
  void import("@tauri-apps/api/event").then(({ emit }) => emit(TOAST, { kind, text, ...o })).catch(() => {});
}

type Emit = (typeof import("@tauri-apps/api/event"))["emit"];
type Listen = (typeof import("@tauri-apps/api/event"))["listen"];

/** Merge what other windows record into `recordingElsewhere`. */
export function mergeRecording(byWindow: Record<string, AppStore["recording"]>): AppStore["recording"] {
  return Object.assign({}, ...Object.values(byWindow));
}

async function shareRecording(emit: Emit, listen: Listen) {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const me = getCurrentWindow().label;
  const others: Record<string, AppStore["recording"]> = {};
  const say = () => void emit(RECORDING, { label: me, recording: useApp.getState().recording }).catch(() => {});
  await listen<{ label: string; recording: AppStore["recording"] }>(RECORDING, (e) => {
    if (e.payload.label === me) return;
    others[e.payload.label] = e.payload.recording ?? {};
    useApp.getState().set({ recordingElsewhere: mergeRecording(others) });
  });
  await listen<{ label: string }>(RECORDING_HELLO, (e) => e.payload.label !== me && say());
  useApp.subscribe((s, p) => s.recording !== p.recording && say());
  await emit(RECORDING_HELLO, { label: me }).catch(() => {});
  // A window that closes while recording: its recording ended with it (best effort).
  window.addEventListener("pagehide", () => void emit(RECORDING, { label: me, recording: {} }).catch(() => {}));
}
