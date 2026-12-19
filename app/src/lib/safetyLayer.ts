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
 * where its card is, so card order isn't arrival order. A card its producer
 * marked as an alarm (link lost) counts whatever its severity or language.
 */
export function criticalAlarm(toasts: readonly Toast[]): string | null {
  let best: { at: number; text: string } | null = null;
  const take = (at: number, text: string) => {
    if (!best || at >= best.at) best = { at, text };
  };
  for (const x of toasts) {
    if (x.lines?.length) {
      for (const l of x.lines) if (x.alarm || alarming(l.severity, l.raw || l.text)) take(l.at, x.title ? `${x.title}: ${l.text}` : l.text);
    } else if (x.alarm || alarming(x.severity, x.raw || x.text)) take(x.at ?? 0, x.text);
  }
  return (best as { at: number; text: string } | null)?.text ?? null;
}
