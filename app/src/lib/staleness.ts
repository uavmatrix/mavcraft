// Stale-data watchdog. The HUD and top bar must never show old values as if
// they were live: when telemetry stops reaching the UI (a stalled core or IPC)
// or the vehicle stops sending heartbeats, they say so.
import type { Telemetry } from "./core";

/** Data older than this is shown as stale. */
export const STALE_MS = 2000;

/**
 * Age of what is on screen, in ms: time since the UI last received telemetry
 * plus how old the vehicle's heartbeat was in that sample. `at` is
 * `performance.now()` when the sample arrived.
 */
export function telemetryAge(tel: Pick<Telemetry, "heartbeat_age_ms"> | null, at: number, now: number): number {
  if (!tel) return 0;
  return Math.max(0, now - at) + Math.max(0, tel.heartbeat_age_ms || 0);
}

export function isStale(tel: Pick<Telemetry, "heartbeat_age_ms"> | null, at: number, now: number): boolean {
  return !!tel && telemetryAge(tel, at, now) > STALE_MS;
}
