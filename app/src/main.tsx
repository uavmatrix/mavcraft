import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import branding from "./branding.json";
import "./i18n";
import "./styles.css";
import { App } from "./App";
import { DetachedVideo } from "./components/DetachedVideo";
import { GadgetBoard } from "./components/GadgetBoard";
import { BOARD, watchBoard } from "./lib/gadgetBoard";
import i18n from "./i18n";
import { startBridge } from "./lib/actions";
import { inTauri } from "./lib/core";
import { startUpdateChecks } from "./lib/updates";

// A detached video window loads `index.html#video=<url>`.
const detached = /^#video=(.+)$/.exec(location.hash);
const videoUrl = detached ? decodeURIComponent(detached[1]) : null;

document.title = videoUrl ?? (BOARD ? i18n.t("gadget.board") : branding.windowTitle);
if (inTauri) {
  void startBridge(!!videoUrl || !!BOARD);
  // Only the main window watches the board and checks for updates.
  if (!videoUrl && !BOARD) {
    void watchBoard();
    void startUpdateChecks();
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>{videoUrl ? <DetachedVideo url={videoUrl} /> : BOARD ? <GadgetBoard /> : <App />}</StrictMode>,
);
