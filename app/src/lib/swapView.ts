// Double-click to swap the Fly view's main view and its panel (map <-> video or HUD).
import { isMobile } from "./platform";
import { useApp } from "./store";
import { hudWindowShown } from "./video";

/**
 * What a double-click on the map, video or HUD must leave alone: controls, markers, menus, tap to aim.
 * [data-over-target] is set on the map while the pointer is over something drawn on a canvas (ADS-B aircraft).
 */
export const NO_SWAP =
  "button, a, input, select, textarea, label, [role=button], [role=slider], [role=menu], [role=menuitem], [contenteditable=true], [data-tap-aim], [data-no-swap], [data-over-target], .leaflet-control, .leaflet-marker-icon, .leaflet-interactive, .leaflet-popup";

/** True when a double-click on `target` should swap the main view and the panel. */
export function swapsOnDoubleClick(target: EventTarget | null): boolean {
  const el = target as { closest?: (sel: string) => unknown } | null;
  return typeof el?.closest !== "function" || !el.closest(NO_SWAP);
}

/**
 * Whether the main view and the panel can swap now: with video, or on desktop
 * the HUD alone (not while the map or the HUD is in its own window).
 * Matches the Fly view (views/FlyView.tsx), the V key and the video menu.
 */
export function canSwapView(s = useApp.getState()): boolean {
  if (s.settings.videoAutoStart && !!s.settings.videoUrl) return true;
  return !isMobile && !s.mapDetached && !hudWindowShown(s);
}
