import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import branding from "./branding.json";
import "./i18n";
import "./styles.css";
import { App } from "./App";
import { DetachedVideo } from "./components/DetachedVideo";
import { startBridge } from "./lib/actions";
import { inTauri } from "./lib/core";
import { startUpdateChecks } from "./lib/updates";

// A detached video window loads `index.html#video=<url>`.
const detached = /^#video=(.+)$/.exec(location.hash);
const videoUrl = detached ? decodeURIComponent(detached[1]) : null;

document.title = videoUrl ?? branding.windowTitle;
if (inTauri) void startBridge(!!videoUrl);
if (inTauri && !videoUrl) void startUpdateChecks();

createRoot(document.getElementById("root")!).render(
  <StrictMode>{videoUrl ? <DetachedVideo url={videoUrl} /> : <App />}</StrictMode>,
);
