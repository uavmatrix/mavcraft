import { describe, expect, it } from "vitest";
import { STALE_MS, STALE_SLOW_MS, isStale, staleAfter, telemetryAge } from "./staleness";

describe("stale telemetry", () => {
  it("is fresh while samples arrive with a recent heartbeat", () => {
    expect(isStale({ heartbeat_age_ms: 300 }, 1000, 1200)).toBe(false);
  });

  it("goes stale when samples stop reaching the UI", () => {
    expect(isStale({ heartbeat_age_ms: 100 }, 1000, 3500)).toBe(true);
  });

  it("goes stale when the vehicle stops sending heartbeats", () => {
    expect(isStale({ heartbeat_age_ms: 2600 }, 1000, 1050)).toBe(true);
  });

  it("adds both ages, and nothing to show is never stale", () => {
    expect(telemetryAge({ heartbeat_age_ms: 500 }, 1000, 2000)).toBe(1500);
    expect(isStale(null, 0, 1e9)).toBe(false);
  });

  it("waits longer on a slow link, where samples come a second or more apart", () => {
    const lora = { heartbeat_age_ms: 1500, link_msgs_per_s: 2 };
    expect(staleAfter(lora)).toBe(STALE_SLOW_MS);
    expect(isStale(lora, 1000, 3000)).toBe(false);
    expect(isStale(lora, 1000, 6000)).toBe(true);
    // A normal link, or one that has gone silent, keeps the short limit.
    expect(staleAfter({ heartbeat_age_ms: 0, link_msgs_per_s: 40 })).toBe(STALE_MS);
    expect(staleAfter({ heartbeat_age_ms: 0, link_msgs_per_s: 0 })).toBe(STALE_MS);
    expect(isStale({ heartbeat_age_ms: 1500, link_msgs_per_s: 40 }, 1000, 3000)).toBe(true);
  });
});
