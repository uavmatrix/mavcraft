// Interface scale for every window (QGC's "UI scaling", Mission Planner's
// Windows scaling). The webview zooms natively, so text, icons, the map and
// the HUD stay sharp and pointer positions stay right.
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { inTauri } from "./core";
import { definePrefs } from "./prefs";
import { isMobile } from "./platform";

export const SCALES = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;
export const SCALE_MIN = 0.7;
export const SCALE_MAX = 2;

export const useUiScale = definePrefs<{ scale: number }>("display", { scale: 1 });

export const clampScale = (v: number) => Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, v)) * 100) / 100;

function apply(scale: number) {
  const z = clampScale(scale);
  // The Android webview has no native zoom: CSS zoom there.
  if (inTauri && !isMobile) void getCurrentWebview().setZoom(z).catch(() => {});
  else document.documentElement.style.setProperty("zoom", String(z));
}

/** Step to the next or previous preset (Ctrl + / Ctrl -). */
export function stepScale(dir: 1 | -1) {
  const cur = useUiScale.getState().scale;
  const next = dir > 0 ? SCALES.find((s) => s > cur + 0.001) : [...SCALES].reverse().find((s) => s < cur - 0.001);
  useUiScale.getState().set({ scale: next ?? cur });
}

let started = false;
/** Apply now and on every change, including changes made in another window. */
export function startUiScale() {
  if (started) return;
  started = true;
  apply(useUiScale.getState().scale);
  useUiScale.subscribe((s, prev) => s.scale !== prev.scale && apply(s.scale));
  // Ctrl/⌘ +, - and 0, like a browser.
  window.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (e.key === "=" || e.key === "+") stepScale(1);
    else if (e.key === "-") stepScale(-1);
    else if (e.key === "0") useUiScale.getState().set({ scale: 1 });
    else return;
    e.preventDefault();
  });
}
