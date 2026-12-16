// The top bar on narrow windows: which step of its less needed parts to hide.

/** How many steps of the bar's less needed parts are hidden (data-squeeze in styles.css, components/TopBar.tsx). */
export const SQUEEZE_MAX = 3;

/**
 * Keep the bar on one line at the minimum window width and with a large UI
 * scale: when it overflows, hide its less needed parts a step at a time (1:
 * the app name and message rates, 2: the internet, terrain, transponder and
 * Remote ID chips, whose drawers still have them, 3: the GPS fix name and the
 * battery voltage, which stay in the chips' tooltips), so Stop demo, the link
 * chip and the Cmd-K button never go off screen. A wider window starts over.
 */
export function nextSqueeze(level: number, overflowing: boolean): number {
  return overflowing && level < SQUEEZE_MAX ? level + 1 : level;
}

