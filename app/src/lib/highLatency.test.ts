import { describe, expect, it } from "vitest";
import { formatBytes, hlState, hlToast, isHighLatency, setHighLatency } from "./highLatency";
import type { HighLatencyLink } from "./core";

const link = (o: Partial<HighLatencyLink>): HighLatencyLink => ({
  url: "serial:/dev/ttyUSB1:19200",
  open: true,
  rx_bytes: 0,
  tx_bytes: 0,
  rx_msgs: 0,
  tx_msgs: 0,
  held: 0,
  rx_age_ms: null,
  hl2_age_ms: null,
  active: false,
  ...o,
});

describe("high latency links", () => {
  it("marks and unmarks a link by URL", () => {
    setHighLatency("udp:14551", true);
    setHighLatency("udp:14551", true);
    expect(isHighLatency("udp:14551")).toBe(true);
    setHighLatency("udp:14551", false);
    expect(isHighLatency("udp:14551")).toBe(false);
  });

  it("formats byte counts", () => {
    expect(formatBytes(812)).toBe("812 B");
    expect(formatBytes(3420)).toBe("3.4 kB");
    expect(formatBytes(45_000)).toBe("45 kB");
    expect(formatBytes(1_230_000)).toBe("1.2 MB");
  });

  it("says what the link is doing", () => {
    expect(hlState(undefined).key).toBe("standby");
    expect(hlState(link({})).key).toBe("standby");
    expect(hlState(link({ active: true, hl2_age_ms: 4200 }))).toEqual({ key: "active", s: 4 });
    expect(hlState(link({ active: false, hl2_age_ms: 90_000 })).key).toBe("standby");
  });
});

describe("satellite toasts", () => {
  const on = { sys: 1, on: true };
  it("says when the vehicle moves to the satellite link", () => {
    expect(hlToast({ sys: 1, on: false }, { sys: 1, on: true, flowing: true }).toast).toBe("on");
  });
  it("says back only once telemetry flows again", () => {
    const lost = hlToast(on, { sys: 1, on: false, flowing: false });
    expect(lost.toast).toBeNull();
    expect(lost.seen.on).toBe(true);
    expect(hlToast(lost.seen, { sys: 1, on: false, flowing: true }).toast).toBe("off");
  });
  it("stays quiet when another vehicle becomes active", () => {
    const r = hlToast(on, { sys: 2, on: false, flowing: true });
    expect(r.toast).toBeNull();
    expect(r.seen).toEqual({ sys: 2, on: false });
    expect(hlToast({ sys: 2, on: false }, { sys: 3, on: true, flowing: true }).toast).toBeNull();
  });
});
