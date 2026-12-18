// The layout the app was closed with, opened again on the next start: the
// view, the open (or pinned) drawer on each side, the Setup and Tools pages, and the
// windows popped out of the main one (streams, the HUD, the map and Setup,
// Tools and Parameters pages). The size and place
// of every window, on whichever monitor, is kept by the window-state plugin on
// the Rust side; panel positions, tiles and gadgets live in the settings.
import { inTauri } from "./core";
import { drawerSide, useApp, type DrawerId, type View } from "./store";
import { TOOLS_PAGES, useTools, type ToolsPage } from "./tools";
import { detachHud, detachVideo, HUD_LABEL, videoWindowUrl } from "./video";
import { detachMap, MAP_LABEL } from "./mapWindow";
import { openPageWindow, pageOfLabel, parsePageKey, usePageWindows, type PageKey } from "./pageWindows";
import { isStaleLinkVideo, keepLinkCamPlace, tidyLinkVideo } from "./uavlink";

const KEY = "mavcraft.layout";
const VIEWS: View[] = ["fly", "plan", "setup", "params", "tools", "plugins"];
const DRAWERS: DrawerId[] = ["link", "sim", "vehicle", "outputs", "preflight", "safety", "alerts", "video", "map", "status", "share", "assistant", "logs", "app", "help"];
/** How often the main window notes which windows are open, ms. */
const WINDOW_POLL_MS = 2000;

export interface Layout {
  view: View;
  /** The open flight drawer (right rail). */
  drawer: DrawerId | null;
  drawerPinned: boolean;
  /** The open app drawer (left rail). */
  appDrawer: DrawerId | null;
  appDrawerPinned: boolean;
  setupPage: string;
  toolsPage: ToolsPage;
  /** Streams showing in their own window. */
  videoWindows: string[];
  /** The HUD has its own window. */
  hudWindow: boolean;
  /** The Fly map has its own window. */
  mapWindow: boolean;
  /** Setup, Tools and Parameters pages in their own windows ("setup:tuning", "tools:inspector", "params"). */
  pageWindows: PageKey[];
}

/** A saved layout, with anything missing or unknown left out. */
export function parseLayout(raw: string | null): Partial<Layout> {
  if (!raw) return {};
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!d || typeof d !== "object") return {};
  const out: Partial<Layout> = {};
  if (VIEWS.includes(d.view as View)) out.view = d.view as View;
  // Each side only takes its own drawers. A layout saved before the app drawers
  // moved to the left rail may hold one of them as `drawer`: it opens on the left.
  const side = (v: unknown, want: "left" | "right") => v === null || (DRAWERS.includes(v as DrawerId) && drawerSide(v as DrawerId) === want);
  if (side(d.drawer, "right")) out.drawer = d.drawer as DrawerId | null;
  if (typeof d.drawerPinned === "boolean") out.drawerPinned = d.drawerPinned;
  if (side(d.appDrawer, "left")) out.appDrawer = d.appDrawer as DrawerId | null;
  else if (d.appDrawer === undefined && d.drawer !== null && side(d.drawer, "left")) {
    out.appDrawer = d.drawer as DrawerId;
    out.drawer = null;
    if (typeof d.drawerPinned === "boolean") out.appDrawerPinned = d.drawerPinned;
    out.drawerPinned = false;
  }
  if (typeof d.appDrawerPinned === "boolean") out.appDrawerPinned = d.appDrawerPinned;
  // Connections used to open on the left. A layout saved then reopens it on the
  // right, unless a flight drawer was open there.
  if (d.appDrawer === "link") {
    out.appDrawer = null;
    out.appDrawerPinned = false;
    if (!out.drawer) {
      out.drawer = "link";
      if (typeof d.appDrawerPinned === "boolean") out.drawerPinned = d.appDrawerPinned;
    }
  }
  if (typeof d.setupPage === "string" && d.setupPage) out.setupPage = d.setupPage;
  if (TOOLS_PAGES.includes(d.toolsPage as ToolsPage)) out.toolsPage = d.toolsPage as ToolsPage;
  if (Array.isArray(d.videoWindows)) out.videoWindows = [...new Set(d.videoWindows.filter((u): u is string => typeof u === "string" && !!u))];
  if (typeof d.hudWindow === "boolean") out.hudWindow = d.hudWindow;
  if (typeof d.mapWindow === "boolean") out.mapWindow = d.mapWindow;
  if (Array.isArray(d.pageWindows)) out.pageWindows = [...new Set(d.pageWindows.filter((k): k is string => !!parsePageKey(k)))];
  return out;
}

function read(): Partial<Layout> {
  try {
    return parseLayout(localStorage.getItem(KEY));
  } catch {
    return {};
  }
}

let saved: Partial<Layout> = {};

function write(p: Partial<Layout>) {
  const next = { ...saved, ...p };
  if (JSON.stringify(next) === JSON.stringify(saved)) return;
  saved = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable */
  }
}

/**
 * Main window only, before the first render: put the saved view and drawer
 * back, then keep saving them. Pop-out windows are opened again by
 * `restoreWindows` once the bridge is up.
 */
export function startLayout() {
  saved = read();
  const app: Partial<ReturnType<typeof useApp.getState>> = {};
  if (saved.view) app.view = saved.view;
  if (saved.drawer !== undefined) app.drawer = saved.drawer;
  if (saved.drawerPinned !== undefined) app.drawerPinned = saved.drawerPinned;
  if (saved.appDrawer !== undefined) app.appDrawer = saved.appDrawer;
  if (saved.appDrawerPinned !== undefined) app.appDrawerPinned = saved.appDrawerPinned;
  if (saved.setupPage) app.setupPage = saved.setupPage;
  useApp.setState(app);
  // Views of a direct link's local ports from the last run: the link gets new
  // ports when it opens again, so they would only wait for video. They are
  // noted by drone and camera, and come back on the new ports.
  tidyLinkVideo([]);
  if (saved.toolsPage) useTools.setState({ page: saved.toolsPage });

  const note = () => {
    const s = useApp.getState();
    write({
      view: s.view,
      drawer: s.drawer,
      drawerPinned: s.drawerPinned,
      appDrawer: s.appDrawer,
      appDrawerPinned: s.appDrawerPinned,
      setupPage: s.setupPage,
      toolsPage: useTools.getState().page,
    });
  };
  useApp.subscribe((s, p) => {
    if (
      s.view !== p.view ||
      s.drawer !== p.drawer ||
      s.drawerPinned !== p.drawerPinned ||
      s.appDrawer !== p.appDrawer ||
      s.appDrawerPinned !== p.appDrawerPinned ||
      s.setupPage !== p.setupPage
    )
      note();
  });
  useTools.subscribe((s, p) => {
    if (s.page !== p.page) note();
  });
}

/**
 * Main window: open the stream, HUD and map windows that were open when the app
 * closed (each comes back where it was), then keep noting which are open.
 * Windows can be opened from other windows too, so the list comes from Tauri
 * rather than from this window's own state.
 */
export async function restoreWindows() {
  if (!inTauri) return;
  const { videoWindows = [], hudWindow = false, mapWindow = false, pageWindows = [] } = saved;
  for (const url of videoWindows) {
    // A direct link camera gets a new local port when its link opens again: its
    // window opens then (lib/uavlink.ts tidyLinkVideo), on the new port.
    if (isStaleLinkVideo(url)) keepLinkCamPlace(url, { place: "window", hud: useApp.getState().settings.videoWindowHudFor?.[url] });
    else await detachVideo(url).catch(() => {});
  }
  if (hudWindow) await detachHud().catch(() => {});
  if (mapWindow) await detachMap().catch(() => {});
  for (const key of pageWindows) await openPageWindow(key).catch(() => {});

  const { getAllWebviewWindows } = await import("@tauri-apps/api/webviewWindow");
  const poll = async () => {
    try {
      const labels = (await getAllWebviewWindows()).map((w) => w.label);
      write({
        videoWindows: labels.map(videoWindowUrl).filter((u): u is string => !!u),
        hudWindow: labels.includes(HUD_LABEL),
        mapWindow: labels.includes(MAP_LABEL),
        pageWindows: labels.map(pageOfLabel).filter((k): k is PageKey => !!k),
      });
    } catch {
      /* keep the last list */
    }
  };
  // Note at once after a stream window opens or closes here, and regularly for
  // windows opened elsewhere (the HUD or a stream from a pop-out's menu).
  useApp.subscribe((s, p) => {
    if (s.detached !== p.detached || s.mapDetached !== p.mapDetached) void poll();
  });
  usePageWindows.subscribe((s, p) => {
    if (s.open !== p.open) void poll();
  });
  setInterval(poll, WINDOW_POLL_MS);
}
