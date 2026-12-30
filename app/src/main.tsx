// First: moves settings saved under the old app name before any store loads.
import "./lib/renameMigration";
import { bootLook } from "./lib/themeBoot";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import branding from "./branding.json";
import "./i18n";
import "./styles.css";
import { App } from "./App";
import { DetachedHud } from "./components/DetachedHud";
import { DetachedMap } from "./components/DetachedMap";
import { DetachedPage } from "./components/DetachedPage";
import { DetachedVideo } from "./components/DetachedVideo";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { GadgetBoard } from "./components/GadgetBoard";
import { BOARD, watchBoard, watchMapDock } from "./lib/gadgetBoard";
import i18n from "./i18n";
import { startBridge } from "./lib/actions";
import { inTauri } from "./lib/core";
import { startQuitQuestion } from "./lib/quit";
import { listen } from "@tauri-apps/api/event";
import { useApp } from "./lib/store";
import { startUpdateChecks } from "./lib/updates";
import { catchUiErrors, refreshDiag } from "./lib/diag";
import { startUiScale } from "./lib/uiScale";
import { isMobile, startPlatform } from "./lib/platform";
import { startResumed } from "./lib/resumed";
import { startSafeArea } from "./lib/safeArea";
import { startBackButton } from "./lib/backButton";
import { startLongPress } from "./lib/longPress";
import { restoreWindows, startLayout } from "./lib/layout";
import { startGadgetUnits } from "./lib/gadgetUnits";
import { startTemplateSync } from "./lib/panelTemplates";
import { serveMapWindow } from "./lib/mapWindow";
import { joinMission, serveMission } from "./lib/missionShare";
import { POPOUT, WINDOW } from "./lib/popout";
import { startLoiterBridge } from "./lib/loiterRadius";
import { pageWindowTitle, parsePageKey } from "./lib/pageWindows";
import { windowTitle } from "./lib/windowTitle";
import { startWindowBridge } from "./lib/windowBridge";
import { senderOf } from "./lib/video";
import { startSubWatch } from "./lib/sub";
import { startHudGuard } from "./lib/hudGuard";
import { startPlanHistory } from "./lib/planHistory";
import { startPlugins } from "./lib/plugins";

// The saved plugin look, so a plugin theme is there from the first paint (not in safe start).
// Pop-outs get a plugin theme's colours but never its style sheet (no safety layer there).
bootLook(!POPOUT);
startPlatform();
startSafeArea();
startBackButton();
startLongPress();
startUiScale();
// A popped-out Dive card draws its own dive graph; only the main window (App) sounds the leak alarm.
if (POPOUT) startSubWatch(false);

// Which window this is comes from the URL hash it was opened with (lib/popout.ts):
// `#video=<url>`, `#hud`, `#map`, `#gadgets=<id>`, `#page=<view>:<page>`, or none for the main window.
const videoUrl = WINDOW.kind === "video" ? (WINDOW.url ?? null) : null;
const HUD = WINDOW.kind === "hud";
const MAP = WINDOW.kind === "map";
const PAGE = WINDOW.kind === "page" ? parsePageKey(WINDOW.page) : null;

const oneSender = videoUrl ? senderOf(videoUrl) : null;
// Pop-outs: what the window shows, then the app ("Map · <app>"), like the titles they open with.
const popTitle = oneSender ? i18n.t("video.senders.named", oneSender) : (videoUrl ?? (HUD ? i18n.t("video.hudWindow") : MAP ? i18n.t("map.window.title") : BOARD ? i18n.t("gadget.board") : null));
document.title = PAGE ? pageWindowTitle(PAGE) : popTitle ? windowTitle(popTitle) : branding.windowTitle;
// The main window opens on the view and drawer it was closed with.
if (!POPOUT) {
  startLayout();
  // Plan undo/redo and the autosave of an unsaved plan (pop-out maps send their edits here).
  startPlanHistory();
  // Every control panel is kept as a template, so a closed one can be added again.
  startTemplateSync();
  // Gadget limits follow the units when these are switched.
  startGadgetUnits();
}
// Plugin gadgets can live in the main window, the pop-out map and gadget boards,
// and every window's Ctrl+K lists plugin commands and pages.
startPlugins();
if (inTauri) {
  catchUiErrors();
  void startBridge(POPOUT);
  // Pop-outs open drawers and windows through the main window, and share alerts and recording state.
  void startWindowBridge();
  // The loiter radius preview reaches a detached Fly map too.
  void startLoiterBridge(POPOUT);
  // Phone/tablet: opening and saving files isn't there yet; say so instead of doing nothing.
  if (isMobile) void listen("dialog-unsupported", () => useApp.getState().toast("info", i18n.t("mobile.noFiles")));
  startResumed();
  // Only the main window watches the board and checks for updates.
  // Every pop-out (HUD, video, gadget board, page) gets the plan from the main
  // window, so mission markers show there too; the map window has its own exchange.
  if (POPOUT && !MAP) void joinMission().catch(() => {});
  if (!POPOUT) {
    void serveMapWindow();
    void serveMission();
    void watchBoard();
    if (!isMobile) void startQuitQuestion().catch(() => {});
    // Map window gadgets show on the Fly view while the map is docked.
    watchMapDock();
    // A phone or tablet has one window; its updates open the Store's APK in the browser.
    if (!isMobile) void restoreWindows();
    // The HUD is never lost to a window that hung or sits on no monitor.
    if (!isMobile && inTauri) void startHudGuard().catch(() => {});
    void startUpdateChecks();
    void refreshDiag();
  }
}

// index.html already showed "web view too old" in #root; the app can't draw there.
const unsupportedWebView = (window as { __unsupportedWebView?: boolean }).__unsupportedWebView === true;
if (!unsupportedWebView) createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* Last resort: any render error shows a message and a Reload button, never a black window. */}
    <ErrorBoundary
      fallback={(e) => (
        <div className="h-full grid place-items-center bg-bg text-fg p-6 text-center">
          <div className="max-w-md">
            <div className="text-base font-semibold">{i18n.t("crash.title")}</div>
            <p className="text-muted text-sm mt-1">{i18n.t("crash.help")}</p>
            <p className="text-dim text-xs mt-2 num break-all">{e.message}</p>
            <button className="btn btn-primary mt-3" onClick={() => location.reload()}>
              {i18n.t("crash.reload")}
            </button>
          </div>
        </div>
      )}
    >
      {videoUrl ? <DetachedVideo url={videoUrl} /> : HUD ? <DetachedHud /> : MAP ? <DetachedMap /> : PAGE ? <DetachedPage page={PAGE} /> : BOARD ? <GadgetBoard /> : <App />}
    </ErrorBoundary>
  </StrictMode>,
);
