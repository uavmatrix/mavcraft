// iPhone and iPad: the strips at the edges of the screen to keep clear (camera
// cutout, rounded corners, home bar), as --safe-top and so on for styles.css.
// The web view's env(safe-area-inset-*) keeps the values of an upright phone
// when the app opens in landscape on one, so the app asks iOS itself (ios.rs).
import { inTauri } from "./core";
import { isIOS, isPhone } from "./platform";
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

async function read() {
  let insets = await invoke<number[]>("safe_area").catch(fromPage);
  // An iPad has the same strips whichever way it is held.
  if (isPhone) insets = sideways(insets, window.innerWidth, window.innerHeight);
  SIDES.forEach((side, i) => document.documentElement.style.setProperty(`--safe-${side}`, `${insets[i]}px`));
}

/** iOS settles a turn of the screen in steps: read now and again once it is done. */
function readSoon() {
  for (const ms of [0, 300, 1000, 3000]) setTimeout(() => void read(), ms);
}

export function startSafeArea() {
  if (!isIOS || !inTauri) return;
  readSoon();
  window.addEventListener("resize", readSoon);
  screen.orientation?.addEventListener("change", readSoon);
  document.addEventListener("visibilitychange", readSoon);
}
