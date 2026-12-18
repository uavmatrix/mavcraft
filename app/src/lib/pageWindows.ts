// Setup, Tools and Parameters pages in windows of their own, so a tuning
// graph, the inspector or the parameter list can sit on another monitor next
// to the Fly view. Right-click a page in the Setup or Tools list (or Setup,
// Params or Tools in the navigation) and pick "Open in new window". Any
// number can be open, one window per page; opening a page that already has a
// window brings that window to the front.
//
// Each window is `page-<view>-<page>` showing `index.html#page=<view>:<page>`,
// so the window-state plugin keeps each page's own monitor, size and place,
// and layout.ts opens the same pages again on the next start.
import { create } from "zustand";
import i18n from "../i18n";
import { windowTitle } from "./windowTitle";
import { mainOnly } from "./popout";
import { useApp } from "./store";
import { isSetupPage, type SetupPage } from "./setupPages";
import { TOOLS_PAGES, type ToolsPage } from "./tools";

/** "setup:<page>", "tools:<page>", "params", "messages" (the Fly view's Messages panel), "fleet" (its Fleet panel) or "telemetry" (its telemetry strip). */
export type PageKey = string;

export type PageRef = { view: "setup"; page: SetupPage } | { view: "tools"; page: ToolsPage } | { view: "params" } | { view: "messages" } | { view: "fleet" } | { view: "telemetry" };

/** The Messages panel in a window of its own; the Fly view hides its strip while it is open. */
export const MESSAGES_PAGE: PageKey = "messages";
/** The Fleet panel (vehicle list, group commands, Hold to stop all) in a window of its own; the Fly view hides its card while it is open. */
export const FLEET_PAGE: PageKey = "fleet";
/** The Fly view's telemetry strip in a window of its own; the Fly view hides the strip while it is open. */
export const TELEMETRY_PAGE: PageKey = "telemetry";

/** Is the telemetry strip popped out (main window: the strip is hidden then)? */
export const telemetryPoppedOut = (open: readonly string[]) => open.includes(TELEMETRY_PAGE);

/** Pages that are a single panel with no page list: their key is the view's name. */
const SINGLE = ["params", "messages", "fleet", "telemetry"] as const;
const isSingle = (k: string): k is (typeof SINGLE)[number] => (SINGLE as readonly string[]).includes(k);

/** What a page key names, or null for one that is not (or no longer) a page. */
export function parsePageKey(key: unknown): PageRef | null {
  if (typeof key !== "string") return null;
  if (isSingle(key)) return { view: key };
  // Checked against the real page lists, so a saved or typed key never reaches a view as an unknown page.
  const [view, page, ...rest] = key.split(":");
  if (rest.length) return null;
  if (view === "tools") return (TOOLS_PAGES as readonly string[]).includes(page) ? { view: "tools", page: page as ToolsPage } : null;
  if (view === "setup") return isSetupPage(page) ? { view: "setup", page } : null;
  return null;
}

export function pageKey(r: PageRef): PageKey {
  return "page" in r ? `${r.view}:${r.page}` : r.view;
}

const LABEL_PREFIX = "page-";

/** The window a page opens in. */
export const pageWindowLabel = (key: PageKey) => LABEL_PREFIX + key.replace(":", "-");

/** The page a window label shows, or null for any other window. */
export function pageOfLabel(label: string): PageKey | null {
  if (!label.startsWith(LABEL_PREFIX)) return null;
  const rest = label.slice(LABEL_PREFIX.length);
  // Page ids have no "-": the first one splits the view from the page.
  const key = isSingle(rest) ? rest : rest.replace("-", ":");
  return parsePageKey(key) ? key : null;
}

/** The page's name, as the navigation shows it. */
export function pageTitle(r: PageRef): string {
  if (r.view === "params") return i18n.t("nav.params");
  if (r.view === "messages") return i18n.t("messages.window");
  if (r.view === "fleet") return i18n.t("fleet.window");
  if (r.view === "telemetry") return i18n.t("tele.window");
  if (r.view === "tools") return i18n.t(`tools.pages.${r.page}`);
  const fw = useApp.getState().t?.firmware;
  const name = i18n.t(`setup.pages.${r.page}`);
  return fw === "px4" ? i18n.t(`setup.px4.pages.${r.page}`, { defaultValue: name }) : name;
}

/** The window's title bar: the page, then the app. */
export const pageWindowTitle = (r: PageRef) => windowTitle(pageTitle(r));

/** Open a page in its own window, or bring its window to the front. The main window opens it. */
export const openPageWindow = mainOnly("openPageWindow", openPageWindowHere);

async function openPageWindowHere(key: PageKey) {
  const r = parsePageKey(key);
  if (!r) return;
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const label = pageWindowLabel(key);
  const open = await WebviewWindow.getByLabel(label);
  if (open) {
    await open.unminimize().catch(() => {});
    return void (await open.setFocus().catch(() => {}));
  }
  const w = new WebviewWindow(label, {
    url: `index.html#page=${key}`,
    title: pageWindowTitle(r),
    width: r.view === "params" ? 1100 : r.view === "messages" ? 1000 : r.view === "fleet" ? 480 : r.view === "telemetry" ? 640 : 980,
    height: r.view === "messages" ? 420 : r.view === "fleet" ? 560 : r.view === "telemetry" ? 110 : 760,
    minWidth: r.view === "fleet" ? 340 : r.view === "telemetry" ? 220 : 480,
    minHeight: r.view === "fleet" ? 240 : r.view === "telemetry" ? 70 : 320,
  });
  usePageWindows.getState().opened(key);
  void w.once("tauri://destroyed", () => usePageWindows.getState().closed(key));
  void w.once("tauri://error", (e) => {
    usePageWindows.getState().closed(key);
    useApp.getState().toast("error", String(e.payload));
  });
}

interface PageWindowsStore {
  /** Main window: pages open in their own window (layout.ts saves them). */
  open: PageKey[];
  /** The right-click menu: where, and for which page. */
  menu: { x: number; y: number; key: PageKey } | null;
  opened: (key: PageKey) => void;
  closed: (key: PageKey) => void;
}

export const usePageWindows = create<PageWindowsStore>((set) => ({
  open: [],
  menu: null,
  opened: (key) => set((s) => (s.open.includes(key) ? s : { open: [...s.open, key] })),
  closed: (key) => set((s) => ({ open: s.open.filter((k) => k !== key) })),
}));

/** onContextMenu for a page in a list: offers "Open in new window". */
export function openPageMenu(e: { preventDefault(): void; stopPropagation(): void; clientX: number; clientY: number }, key: PageKey) {
  e.preventDefault();
  e.stopPropagation();
  usePageWindows.setState({ menu: { x: e.clientX, y: e.clientY, key } });
}

export const closePageMenu = () => usePageWindows.setState({ menu: null });
