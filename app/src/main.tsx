import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import branding from "./branding.json";
import "./i18n";
import "./styles.css";
import { App } from "./App";
import { startBridge } from "./lib/actions";
import { inTauri } from "./lib/core";

document.title = branding.windowTitle;
if (inTauri) void startBridge();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
