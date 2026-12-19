// The plugin look (a plugin theme's colours and style sheet), saved so it is
// on the page before the first paint, in every window. The main window
// decides it (pluginContent.ts syncPluginLook: only while the theme's plugin
// runs) and saves it here; other windows follow through the storage event.
// Safe start (--no-plugins, which src-tauri/plugins.rs boot_script tells
// every window before any script runs) drops it instead of drawing it.
//
// No imports on purpose: main.tsx loads this before anything else.

export const LOOK_KEY = "mavcraft.pluginLook";
const STYLE_ID = "mc-plugin-theme";

export interface SavedLook {
  /** "plugin/theme" */
  key: string;
  /** Plugin version and install time, so an update reads its style sheet again. */
  ver: string;
  colors: Record<string, string>;
  /** The checked style sheet, its relative url()s made plugin URLs. */
  css: string;
}

/**
 * Kept on <html> while a plugin style sheet is on, so no rule can hide the
 * whole page (and the safety layer with it). Inline !important wins over
 * any style sheet.
 */
const PINNED: Record<string, string> = {
  display: "block",
  visibility: "visible",
  opacity: "1",
  filter: "none",
  transform: "none",
  "clip-path": "none",
  mask: "none",
  "content-visibility": "visible",
};

declare global {
  interface Window {
    /** Set by the core's boot script in safe start. */
    __MC_NO_PLUGINS__?: boolean;
  }
}

export const safeStart = () => typeof window !== "undefined" && !!window.__MC_NO_PLUGINS__;

export function readLook(): SavedLook | null {
  try {
    const raw = localStorage.getItem(LOOK_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as SavedLook;
    if (!v || typeof v.key !== "string" || typeof v.css !== "string" || typeof v.colors !== "object" || !v.colors) return null;
    return v;
  } catch {
    return null;
  }
}

let applied: string[] = [];
/** Put a theme's colours on the page (over the dark or light look), taking off the last one's. */
export function applyThemeColors(colors: Record<string, string>, root: HTMLElement = document.documentElement) {
  for (const k of applied) if (!(k in colors)) root.style.removeProperty(`--${k}`);
  for (const [k, v] of Object.entries(colors)) root.style.setProperty(`--${k}`, v);
  applied = Object.keys(colors);
}

let pinned = false;
/** Put the style sheet on the page (last in <head>, so it wins), or take it off. */
export function applyThemeCss(css: string, doc: Document = document) {
  let el = doc.getElementById(STYLE_ID) as HTMLStyleElement | null;
  const root = doc.documentElement;
  if (!css) {
    el?.remove();
    if (pinned) for (const k of Object.keys(PINNED)) root.style.removeProperty(k);
    pinned = false;
    return;
  }
  if (!el) {
    el = doc.createElement("style");
    el.id = STYLE_ID;
  }
  if (el.textContent !== css) el.textContent = css;
  // Last in <head>: after the app's own styles (dev mode adds those as it goes).
  if (el.parentNode !== doc.head || el.nextSibling) doc.head.appendChild(el);
  for (const [k, v] of Object.entries(PINNED)) root.style.setProperty(k, v, "important");
  pinned = true;
}

/** Show a saved look (null: the plain one). */
/**
 * Style sheets only in the main window, which draws the protected safety
 * layer; pop-outs (HUD, map, video, pages) take a plugin theme's colours only.
 */
let sheetsHere = true;
/**
 * The safety layer is only safe from a sheet in the top layer (popover); a
 * webview without it gets a plugin theme's colours only.
 */
const topLayer = () => typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;

export function applyLook(look: SavedLook | null) {
  if (typeof document === "undefined") return;
  applyThemeColors(look?.colors ?? {});
  applyThemeCss(sheetsHere && topLayer() ? (look?.css ?? "") : "");
}

/** Save the look for the next start and the other windows, and show it here. */
export function saveLook(look: SavedLook | null) {
  try {
    const raw = look ? JSON.stringify(look) : null;
    if (raw === null) localStorage.removeItem(LOOK_KEY);
    else if (localStorage.getItem(LOOK_KEY) !== raw) localStorage.setItem(LOOK_KEY, raw);
  } catch {
    // Full or blocked storage: it still shows now, just not before the next first paint.
  }
  applyLook(look);
}

let booted = false;
/** At start, before the first paint: the saved look, or none in safe start. */
export function bootLook(main = true) {
  if (booted || typeof window === "undefined") return;
  booted = true;
  sheetsHere = main;
  if (safeStart()) {
    try {
      localStorage.removeItem(LOOK_KEY);
    } catch {
      // nothing saved to drop
    }
    return;
  }
  applyLook(readLook());
  // Another window (the main one) changed it.
  window.addEventListener("storage", (e) => {
    if (e.key === LOOK_KEY || e.key === null) applyLook(safeStart() ? null : readLook());
  });
}
