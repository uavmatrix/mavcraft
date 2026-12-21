// Stale-data watchdog. The HUD and top bar must never show old values as if
// they were live: when telemetry stops reaching the UI (a stalled core or IPC)
// or the vehicle stops sending heartbeats, they say so.
import type { Telemetry } from "./core";

/** Data older than this is shown as stale. */
export const STALE_MS = 2000;

/**
 * The core reports `u64::MAX` as the heartbeat age until a heartbeat has been
 * heard. Anything this large (over 30,000 years) means "never", not an age.
 */
const NEVER_HEARD_MS = 1e15;

/** Heartbeat age in ms, or null when no heartbeat has been heard yet. */
export function heartbeatAge(tel: Pick<Telemetry, "heartbeat_age_ms"> | null): number | null {
  const a = tel?.heartbeat_age_ms;
  if (a == null || !Number.isFinite(a) || a >= NEVER_HEARD_MS) return null;
  return Math.max(0, a);
}

/**
 * Age of what is on screen, in ms: time since the UI last received telemetry
 * plus how old the vehicle's heartbeat was in that sample. `at` is
 * `performance.now()` when the sample arrived. Infinity when no heartbeat has
 * been heard yet.
 */
export function telemetryAge(tel: Pick<Telemetry, "heartbeat_age_ms"> | null, at: number, now: number): number {
  if (!tel) return 0;
  const hb = heartbeatAge(tel);
  return hb === null ? Infinity : Math.max(0, now - at) + hb;
}

/**
 * How long ago data stopped, for the HUD: `seconds` with \u0001 replaced
 * under a minute ("12 s"), m:ss after that ("2:05"). Null when no heartbeat
 * was ever heard, so there is no age to show.
 */
export function staleAge(ageMs: number, seconds: string): string | null {
  if (!Number.isFinite(ageMs)) return null;
  const sec = Math.max(0, Math.round(ageMs / 1000));
  if (sec < 60) return seconds.replace("\u0001", String(sec));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/** On a slow link (a LoRa tracker sending a message or two a second), data this old is still current. */
export const STALE_SLOW_MS = 6000;
/** Below this many messages a second the link counts as slow. */
export const SLOW_LINK_MSGS = 5;

/** Over a high latency (satellite) link an update comes every 5 s or so: this old is still current. */
export const STALE_HL_MS = 15000;

type StaleTel = Pick<Telemetry, "heartbeat_age_ms"> & Partial<Pick<Telemetry, "link_msgs_per_s" | "high_latency">>;

/** The link says the values on screen are old (store flags): a readout without a stale mark of its own dims while this is true. */
export const valuesOld = (s: { vehicleLost: boolean; telemetryStale: boolean }) => s.vehicleLost || s.telemetryStale;

/** How old data may get before it is shown as stale, for this link. */
export function staleAfter(tel: StaleTel | null): number {
  if (tel?.high_latency) return STALE_HL_MS;
  const rate = tel?.link_msgs_per_s ?? 0;
  return rate > 0 && rate < SLOW_LINK_MSGS ? STALE_SLOW_MS : STALE_MS;
}

export function isStale(tel: StaleTel | null, at: number, now: number): boolean {
  return !!tel && telemetryAge(tel, at, now) > staleAfter(tel);
}
