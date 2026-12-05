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

/** On a slow link (a LoRa tracker sending a message or two a second), data this old is still current. */
export const STALE_SLOW_MS = 6000;
/** Below this many messages a second the link counts as slow. */
export const SLOW_LINK_MSGS = 5;

type StaleTel = Pick<Telemetry, "heartbeat_age_ms"> & Partial<Pick<Telemetry, "link_msgs_per_s">>;

/** How old data may get before it is shown as stale, for this link. */
export function staleAfter(tel: StaleTel | null): number {
  const rate = tel?.link_msgs_per_s ?? 0;
  return rate > 0 && rate < SLOW_LINK_MSGS ? STALE_SLOW_MS : STALE_MS;
}

export function isStale(tel: StaleTel | null, at: number, now: number): boolean {
  return !!tel && telemetryAge(tel, at, now) > staleAfter(tel);
}
