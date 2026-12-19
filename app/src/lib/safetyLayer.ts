// What the protected safety layer (components/SafetyLayer.tsx) shows, kept
// pure for tests.
import type { Toast } from "./store";
import { isSafety } from "./silence";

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

/** A critical alarm or failsafe: critical severity, or a safety alarm by its words (silence.ts: "Battery failsafe" at warning). */
const alarming = (severity: number, raw: string) => severity <= CRITICAL_SEVERITY || isSafety(severity, raw);

/**
 * The newest critical alarm or failsafe up now, as one line; null when none.
 * Newest by when each was last seen, across all cards: a repeated alarm stays
 * where its card is, so card order isn't arrival order.
 */
export function criticalAlarm(toasts: readonly Toast[], now = Date.now()): string | null {
  let best: { at: number; text: string } | null = null;
  toasts.forEach((x, i) => {
    if (x.lines?.length) {
      for (const l of x.lines) {
        if (!alarming(l.severity, l.raw || l.text)) continue;
        if (!best || l.at >= best.at) best = { at: l.at, text: x.title ? `${x.title}: ${l.text}` : l.text };
      }
    } else if (alarming(x.severity, x.raw || x.text)) {
      // An ungrouped card has no time of its own: by its place, after any line seen before now.
      const at = now - (toasts.length - i);
      if (!best || at >= best.at) best = { at, text: x.text };
    }
  });
  return (best as { at: number; text: string } | null)?.text ?? null;
}
