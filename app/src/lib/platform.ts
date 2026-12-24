// Phone and tablet (Android, iPhone and iPad) build: what the UI changes there, and the view
// only shield. The same UI runs everywhere; `html[data-mobile]` and
// `html[data-phone]` switch on touch sizes in styles.css, and components read
// `isMobile` / `isPhone` for what a phone does differently (one video at a
// time, no pop-out windows, no in-app updates).

import { useApp, type Settings as AppSettings } from "./store";
import { refuseViewOnly } from "./safety";

/**
 * Whether this is an iPhone or iPad. An iPad's web view calls itself a Mac, and
 * no Mac has a touch screen.
 */
export function iosDevice(ua: string, touchPoints: number): boolean {
  return /iPhone|iPad/i.test(ua) || (/Macintosh/i.test(ua) && touchPoints > 1);
}

/** True in the iPhone and iPad app. */
export const isIOS: boolean = typeof navigator !== "undefined" && iosDevice(navigator.userAgent, navigator.maxTouchPoints);

/** True in the Android, iPhone and iPad app (and a mobile browser previewing the UI). */
export const isMobile: boolean = isIOS || (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent));

/** A phone: the short side of the screen is under 600 CSS px (tablets are bigger). */
export function phoneSized(w: number, h: number): boolean {
  return Math.min(w, h) < 600;
}

export const isPhone: boolean = isMobile && typeof window !== "undefined" && phoneSized(window.screen?.width ?? window.innerWidth, window.screen?.height ?? window.innerHeight);

/**
 * Whether a pointer or key event on `target` must be stopped because it is an
 * action (marked `data-action`) and this device is view only.
 */
export function blockedByViewOnly(target: EventTarget | null, viewOnly: boolean): boolean {
  if (!viewOnly) return false;
  const el = target as Element | null;
  return !!el?.closest?.("[data-action]");
}

const MOBILE_DEFAULTS_KEY = "mavcraft.mobileDefaults";

/** Phone/tablet defaults, in the order they were added (index + 1 = version). */
const MOBILE_DEFAULTS: Partial<AppSettings>[] = [
  // v1: the Fly view's telemetry strip covers the video on a small screen
  // (the HUD already shows those values). It can be turned on again.
  { teleStrip: false },
];

/** The defaults an install at version `v` hasn't had yet, merged. */
export function mobileDefaultsSince(v: number): Partial<AppSettings> {
  return Object.assign({}, ...MOBILE_DEFAULTS.slice(Math.max(0, v)));
}

let started = false;

/** Mark the page for mobile CSS and keep the view only state on <html>. */
export function startPlatform() {
  if (started) return;
  started = true;
  const root = document.documentElement;
  if (isMobile) {
    root.dataset.mobile = "";
    // First start on a phone or tablet: video first (layout A), map in the
    // corner, messages folded to their one-line strip.
    if (!localStorage.getItem("mavcraft.settings")) useApp.getState().setSettings({ mainView: "video", logOpen: false });
    // Phone/tablet defaults added later, applied once to installs that predate them.
    const v = Number(localStorage.getItem(MOBILE_DEFAULTS_KEY) ?? 0);
    const patch = mobileDefaultsSince(v);
    if (Object.keys(patch).length) useApp.getState().setSettings(patch);
    localStorage.setItem(MOBILE_DEFAULTS_KEY, String(MOBILE_DEFAULTS.length));
  }
  if (isPhone) root.dataset.phone = "";
  if (isIOS) {
    root.dataset.ios = "";
    // Draw to the edges of the screen (styles.css keeps the controls clear of
    // the camera cutout and the home bar), and don't zoom the page when a
    // small text field gets the focus.
    document.querySelector('meta[name="viewport"]')?.setAttribute("content", "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover");
  }
  const mark = (on: boolean) => (on ? (root.dataset.viewOnly = "") : delete root.dataset.viewOnly);
  mark(useApp.getState().settings.viewOnly);
  useApp.subscribe((s, prev) => s.settings.viewOnly !== prev.settings.viewOnly && mark(s.settings.viewOnly));
  // Action buttons stay visible but greyed (styles.css); this stops the press
  // itself, before any React handler, and says why.
  const stop = (e: Event) => {
    if (!blockedByViewOnly(e.target, useApp.getState().settings.viewOnly)) return;
    if (e instanceof KeyboardEvent && e.key !== "Enter" && e.key !== " " && !e.key.startsWith("Arrow")) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "click" || e.type === "keydown") refuseViewOnly();
  };
  for (const type of ["pointerdown", "mousedown", "touchstart", "click", "keydown"]) window.addEventListener(type, stop, { capture: true });
}
