// iPhone and iPad: the strips at the edges of the screen to keep clear (camera
// cutout, rounded corners, home bar), as --safe-top and so on for styles.css.
// The web view's env(safe-area-inset-*) keeps the values of an upright phone
// when the app opens in landscape on one, so the app asks iOS itself (ios.rs).
import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "./core";
import { isIOS } from "./platform";

const SIDES = ["top", "right", "bottom", "left"] as const;

async function read() {
  const insets = await invoke<number[]>("safe_area");
  SIDES.forEach((side, i) => document.documentElement.style.setProperty(`--safe-${side}`, `${insets[i]}px`));
}

/** iOS settles a turn of the screen in steps: read now and again once it is done. */
function readSoon() {
  for (const ms of [0, 300, 1000, 3000]) setTimeout(() => void read().catch(() => {}), ms);
}

export function startSafeArea() {
  if (!isIOS || !inTauri) return;
  readSoon();
  window.addEventListener("resize", readSoon);
  screen.orientation?.addEventListener("change", readSoon);
  document.addEventListener("visibilitychange", readSoon);
}
