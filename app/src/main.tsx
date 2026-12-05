import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import branding from "./branding.json";
import "./i18n";
import "./styles.css";
import { App } from "./App";
import { DetachedHud } from "./components/DetachedHud";
import { DetachedMap } from "./components/DetachedMap";
import { DetachedVideo } from "./components/DetachedVideo";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { GadgetBoard } from "./components/GadgetBoard";
import { BOARD, watchBoard } from "./lib/gadgetBoard";
import i18n from "./i18n";
import { startBridge } from "./lib/actions";
import { inTauri } from "./lib/core";
import { startUpdateChecks } from "./lib/updates";
import { catchUiErrors, refreshDiag } from "./lib/diag";
import { startUiScale } from "./lib/uiScale";
import { restoreWindows, startLayout } from "./lib/layout";
import { startTemplateSync } from "./lib/panelTemplates";
import { MAP_HASH, serveMapWindow } from "./lib/mapWindow";

startUiScale();

// A detached video window loads `index.html#video=<url>`.
const detached = /^#video=(.+)$/.exec(location.hash);
const videoUrl = detached ? safeDecode(detached[1]) : null;
// The HUD window loads `index.html#hud`.
const HUD = location.hash === "#hud";
// The Fly map window loads `index.html#map`.
const MAP = location.hash === MAP_HASH;
// Any pop-out window, as opposed to the main one.
const POPOUT = !!videoUrl || HUD || MAP || !!BOARD;

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

document.title = videoUrl ?? (HUD ? i18n.t("video.hudWindow") : MAP ? i18n.t("map.window.title") : BOARD ? i18n.t("gadget.board") : branding.windowTitle);
// The main window opens on the view and drawer it was closed with.
if (!POPOUT) {
  startLayout();
  // Every control panel is kept as a template, so a closed one can be added again.
  startTemplateSync();
}
if (inTauri) {
  catchUiErrors();
  void startBridge(POPOUT);
  // Only the main window watches the board and checks for updates.
  if (!POPOUT) {
    void serveMapWindow();
    void watchBoard();
    void restoreWindows();
    void startUpdateChecks();
    void refreshDiag();
  }
}

createRoot(document.getElementById("root")!).render(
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
      {videoUrl ? <DetachedVideo url={videoUrl} /> : HUD ? <DetachedHud /> : MAP ? <DetachedMap /> : BOARD ? <GadgetBoard /> : <App />}
    </ErrorBoundary>
  </StrictMode>,
);
