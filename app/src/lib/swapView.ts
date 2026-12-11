// Double-click to swap the Fly view's main view and its panel (map <-> video or HUD).

/** What a double-click on the map, video or HUD must leave alone: controls, markers, menus, tap to aim. */
export const NO_SWAP =
  "button, a, input, select, textarea, label, [role=button], [role=slider], [role=menu], [role=menuitem], [contenteditable=true], [data-tap-aim], [data-no-swap], .leaflet-control, .leaflet-marker-icon, .leaflet-interactive, .leaflet-popup";

/** True when a double-click on `target` should swap the main view and the panel. */
export function swapsOnDoubleClick(target: EventTarget | null): boolean {
  const el = target as { closest?: (sel: string) => unknown } | null;
  return typeof el?.closest !== "function" || !el.closest(NO_SWAP);
}
