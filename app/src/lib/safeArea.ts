// Phones and tablets: the strips at the edges of the screen to keep clear (camera
// cutout, rounded corners, home bar), as --safe-top and so on for styles.css.
// The web view's env(safe-area-inset-*) keeps the values of an upright iPhone
// when the app opens in landscape on one, and of the side the cutout was on when
// an Android phone is turned over. So the app asks the system itself: ios.rs, and
// MavCraftScreen in Android's MainActivity.
import { inTauri } from "./core";
import { isIOS, isMobile, isPhone } from "./platform";
import { useUiScale } from "./uiScale";
import { invoke } from "./vehicleInvoke";

const SIDES = ["top", "right", "bottom", "left"] as const;
/** What the home bar takes on an iPhone on its side. */
const HOME_BAR = 21;

/**
 * iOS too can go on giving an upright iPhone's strips after the app has turned:
 * the cutout at the top and nothing at the sides. On its side the cutout is at
 * the left or the right, and iOS keeps the same strip clear at both.
 */
export function sideways([top, right, bottom, left]: number[], width: number, height: number): number[] {
  const upright = top > 0 && !left && !right;
  return width > height && upright ? [0, top, Math.min(bottom, HOME_BAR), top] : [top, right, bottom, left];
}

/** The web view's own values, for when iOS doesn't answer. */
function fromPage(): number[] {
  const probe = document.createElement("div");
  probe.style.cssText = `position:fixed;visibility:hidden;padding:${SIDES.map((s) => `env(safe-area-inset-${s})`).join(" ")}`;
  document.body.append(probe);
  const p = getComputedStyle(probe);
  const insets = [p.paddingTop, p.paddingRight, p.paddingBottom, p.paddingLeft].map((v) => parseFloat(v) || 0);
  probe.remove();
  return insets;
}

declare global {
  interface Window {
    /**
     * What MainActivity.kt tells the page: the cutout in screen pixels ("top,right,bottom,left")
     * and the camera for QR codes ("back", "front" or "" for none).
     */
    MavCraftScreen?: { cutout(): string; qrCamera(): string };
  }
}

/** Android's own answer in the page's pixels, or null when there is none. */
export function androidCutout(answer: string | undefined, scale: number): number[] | null {
  const px = (answer ?? "").split(",").map((v) => Number.parseFloat(v) / scale);
  return px.length === 4 && px.every((v) => v >= 0) ? px.map((v) => Math.round(v * 10) / 10) : null;
}

async function read() {
  let insets = isIOS ? await invoke<number[]>("safe_area").catch(fromPage) : (androidCutout(window.MavCraftScreen?.cutout(), devicePixelRatio * (Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1)) ?? fromPage());
  // An iPad has the same strips whichever way it is held.
  if (isIOS && isPhone) insets = sideways(insets, window.innerWidth, window.innerHeight);
  SIDES.forEach((side, i) => document.documentElement.style.setProperty(`--safe-${side}`, `${insets[i]}px`));
}

/** The system settles a turn of the screen in steps: read now and again once it is done. */
function readSoon() {
  for (const ms of [0, 300, 1000, 3000]) setTimeout(() => void read(), ms);
}

export function startSafeArea() {
  if (!isMobile || !inTauri) return;
  readSoon();
  window.addEventListener("resize", readSoon);
  screen.orientation?.addEventListener("change", readSoon);
  // The interface size is a zoom of the page on Android: the same strip is fewer of its pixels.
  useUiScale.subscribe(readSoon);
  document.addEventListener("visibilitychange", readSoon);
}
