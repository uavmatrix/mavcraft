import { describe, expect, it } from "vitest";
import { isStale, telemetryAge } from "./staleness";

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
});
