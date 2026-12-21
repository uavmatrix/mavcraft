import { describe, expect, it } from "vitest";
import { STALE_MS, STALE_SLOW_MS, heartbeatAge, isStale, staleAfter, staleAge, telemetryAge, valuesOld } from "./staleness";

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

describe("never heard a heartbeat", () => {
  // The core sends u64::MAX until the first heartbeat; JSON turns it into this.
  const never = { heartbeat_age_ms: 18446744073709551615 };

  it("is not an age", () => {
    expect(heartbeatAge(never)).toBeNull();
    expect(heartbeatAge({ heartbeat_age_ms: 1500 })).toBe(1500);
    expect(telemetryAge(never, 0, 100)).toBe(Infinity);
    expect(isStale(never, 0, 0)).toBe(true);
  });

  it("has no age to show", () => {
    expect(staleAge(telemetryAge(never, 0, 100), "\u0001 s")).toBeNull();
  });
});

describe("stale age on the HUD", () => {
  it("counts seconds, then minutes", () => {
    expect(staleAge(telemetryAge({ heartbeat_age_ms: 3400 }, 0, 100), "\u0001 s")).toBe("4 s");
    expect(staleAge(59_400, "\u0001 с")).toBe("59 с");
    expect(staleAge(125_000, "\u0001 s")).toBe("2:05");
    expect(staleAge(3_600_000, "\u0001 s")).toBe("60:00");
  });
});

describe("high latency (satellite) link", () => {
  it("keeps an update every 5 s current, then goes stale", () => {
    expect(isStale({ heartbeat_age_ms: 6000, high_latency: true }, 0, 0)).toBe(false);
    expect(isStale({ heartbeat_age_ms: 14_000, high_latency: true }, 0, 0)).toBe(false);
    expect(isStale({ heartbeat_age_ms: 16_000, high_latency: true }, 0, 0)).toBe(true);
    expect(isStale({ heartbeat_age_ms: 6000, high_latency: false }, 0, 0)).toBe(true);
  });
});

describe("values of a link that went quiet", () => {
  it("are old once the vehicle is lost or telemetry stops, and not before", () => {
    expect(valuesOld({ vehicleLost: false, telemetryStale: false })).toBe(false);
    expect(valuesOld({ vehicleLost: true, telemetryStale: false })).toBe(true);
    expect(valuesOld({ vehicleLost: false, telemetryStale: true })).toBe(true);
  });
  it("count a satellite link's 10 s gap as current, for the round instruments' OFF flag too", () => {
    expect(isStale({ heartbeat_age_ms: 10_000, high_latency: true }, 0, 0)).toBe(false);
    expect(isStale({ heartbeat_age_ms: 10_000 }, 0, 0)).toBe(true);
  });
});
