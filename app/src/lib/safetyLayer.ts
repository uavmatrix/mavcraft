// What the protected safety layer (components/SafetyLayer.tsx) shows, kept
// pure for tests.
import type { Toast } from "./store";

/** MAVLink severities that are critical: emergency, alert, critical (battery failsafe, link lost...). */
export const CRITICAL_SEVERITY = 2;

/**
 * The layer is drawn while a plugin could hide or change the app's own
 * safety UI (a plugin theme, a view shown by a plugin) or while a plugin
 * flies. Otherwise the app's own top bar and alarms are what the pilot sees.
 */
export function safetyLayerShown(s: { themed: boolean; replaced: boolean; flying: number }): boolean {
  return s.themed || s.replaced || s.flying > 0;
}

/** The newest critical alarm or failsafe up now (toasts are oldest first), as one line; null when none. */
export function criticalAlarm(toasts: readonly Toast[]): string | null {
  for (let i = toasts.length - 1; i >= 0; i--) {
    const x = toasts[i];
    if (x.lines?.length) {
      const l = x.lines.filter((y) => y.severity <= CRITICAL_SEVERITY).sort((a, b) => b.at - a.at)[0];
      if (l) return x.title ? `${x.title}: ${l.text}` : l.text;
    } else if (x.severity <= CRITICAL_SEVERITY) return x.text;
  }
  return null;
}
