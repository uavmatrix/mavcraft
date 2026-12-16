// Pop-out windows (HUD, video streams, the Fly map, the gadget board, Setup,
// Tools and Parameters pages) are
// separate webviews with their own copy of the UI state. This file is what
// lets them behave like the main window without each one wiring it again:
//
// - which window this is (`WINDOW`), from the URL hash it was opened with;
// - `mainOnly(name, fn)`: work only the main window can do (open or close
//   other windows, it owns their bookkeeping) is sent there from a pop-out;
// - `mainUiPatch`: UI state that only exists in the main window (the view,
//   the drawers) is forwarded there when a pop-out changes it, so a menu item
//   or palette command that opens a drawer opens it in the main window.
//
// No store imports here: lib/windowBridge.ts wires the stores to this.

export type WindowKind = "main" | "video" | "hud" | "map" | "gadgets" | "page";

export interface WindowInfo {
  kind: WindowKind;
  /** The stream a video window shows. */
  url?: string;
  /** The Setup, Tools or Parameters page a page window shows ("setup:tuning", "tools:inspector", "params"). */
  page?: string;
}

/** What window an `index.html<hash>` is. */
export function windowFor(hash: string): WindowInfo {
  const video = /^#video=(.+)$/.exec(hash);
  if (video) return { kind: "video", url: safeDecode(video[1]) };
  if (hash === "#hud") return { kind: "hud" };
  if (hash === "#map") return { kind: "map" };
  if (/^#gadgets=\w+$/.test(hash)) return { kind: "gadgets" };
  const page = /^#page=([\w:-]+)$/.exec(hash);
  if (page) return { kind: "page", page: page[1] };
  return { kind: "main" };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** This window. */
export const WINDOW: WindowInfo = typeof location === "undefined" ? { kind: "main" } : windowFor(location.hash);
/** Any pop-out window, as opposed to the main one. */
export const POPOUT = WINDOW.kind !== "main";

export const MAIN_LABEL = "main";
/** A pop-out asks the main window to run a `mainOnly` command. */
export const RUN_IN_MAIN = "mavcraft://run-in-main";
/** A pop-out changed main-window UI state (view, drawers). */
export const MAIN_UI = "mavcraft://main-ui";

export interface RunInMain {
  name: string;
  args: unknown[];
}

export interface MainUi {
  store: string;
  patch: Record<string, unknown>;
}

const handlers = new Map<string, (...args: never[]) => unknown>();

/**
 * Wrap work that only the main window may do. Called in the main window it
 * runs at once; in a pop-out it is sent to the main window (arguments must be
 * plain JSON). `name` must be unique.
 */
export function mainOnly<A extends unknown[]>(name: string, fn: (...args: A) => unknown): (...args: A) => Promise<void> {
  if (handlers.has(name)) throw new Error(`mainOnly: ${name} is already registered`);
  handlers.set(name, fn as (...args: never[]) => unknown);
  return async (...args: A) => {
    if (!POPOUT) return void (await fn(...args));
    await sendToMain(RUN_IN_MAIN, { name, args } satisfies RunInMain);
  };
}

/** Main window: run a command a pop-out sent. Unknown names are ignored. */
export async function runMainCommand(msg: RunInMain): Promise<boolean> {
  const fn = handlers.get(msg.name) as ((...a: unknown[]) => unknown) | undefined;
  if (!fn || !Array.isArray(msg.args)) return false;
  await fn(...msg.args);
  return true;
}

/** Names of the registered main-only commands (for tests). */
export const mainOnlyNames = () => [...handlers.keys()];

export async function sendToMain(event: string, payload: unknown) {
  const { emitTo } = await import("@tauri-apps/api/event");
  await emitTo(MAIN_LABEL, event, payload).catch(() => {});
}

/**
 * The keys in `keys` that differ between `next` and `prev`, with their new
 * values, or null when none changed.
 */
export function mainUiPatch<T extends object>(next: T, prev: T, keys: readonly (keyof T)[]): Partial<T> | null {
  let out: Partial<T> | null = null;
  for (const k of keys) {
    if (!Object.is(next[k], prev[k])) (out ??= {} as Partial<T>)[k] = next[k];
  }
  return out;
}

/** Bring the main window to the front (after a pop-out opened something there). */
export async function focusMain() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  await w.unminimize?.().catch(() => {});
  await w.setFocus().catch(() => {});
}
