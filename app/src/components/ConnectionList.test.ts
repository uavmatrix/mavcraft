import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import { activeFilter, batteryReading, linkKind, linkMatches, linkText, linkTone, summaryTitle } from "./ConnectionList";
import { linkSummary, type UavLink } from "../lib/uavlink";

const uav = (o: Partial<UavLink> = {}): UavLink => ({
  id: "a".repeat(64),
  state: "connected",
  path: "direct",
  rttMs: 5,
  rxBytes: 0,
  txBytes: 0,
  telemetryActive: true,
  videoActive: false,
  access: "granted",
  viewOnly: false,
  approvalCode: null,
  dashboardUrl: null,
  droneName: null,
  brandName: null,
  videoUrls: [],
  camerasActive: [],
  error: null,
  ...o,
});

describe("connection rows", () => {
  it("tells link kinds apart", () => {
    expect(linkKind(`uavlink:${"a".repeat(64)}`)).toBe("uav");
    expect(linkKind("serial:COM5:115200")).toBe("serial");
    expect(linkKind("tcp:127.0.0.1:5760")).toBe("tcp");
    expect(linkKind("udpin:0.0.0.0:14550")).toBe("udp");
  });

  it("names links the way people say them", () => {
    expect(linkText("serial:COM5:115200")).toContain("COM5");
    expect(linkText("udpin:0.0.0.0:14551")).toContain("14551");
  });

  it("gives the battery reading the vehicle sends", () => {
    expect(batteryReading({ battery_remaining: 62, battery_voltage: 15.82 })).toBe("62%, 15.8 V");
    expect(batteryReading({ battery_remaining: 62, battery_voltage: 0 })).toBe("62%");
    expect(batteryReading({ battery_remaining: -1, battery_voltage: 15.8 })).toBe("15.8 V");
    expect(batteryReading({ battery_remaining: -1, battery_voltage: 0 })).toBe("");
  });

  it("shows the worst state of a link", () => {
    expect(linkTone([{ health: "ok" }], undefined, false)).toBe("ok");
    expect(linkTone([], undefined, false)).toBe("warn");
    expect(linkTone([{ health: "ok" }, { health: "lost" }], undefined, false)).toBe("bad");
    expect(linkTone([{ health: "ok" }], uav({ access: "pending" }), true)).toBe("warn");
    expect(linkTone([], uav({ access: "denied" }), true)).toBe("bad");
    expect(linkTone([{ health: "ok" }], uav(), true)).toBe("ok");
    // The second link to a vehicle: heard, so not waiting.
    expect(linkTone([], undefined, false, true)).toBe("ok");
    expect(linkTone([], uav(), true, true)).toBe("ok");
    expect(linkTone([], uav({ access: "pending" }), true, true)).toBe("warn");
    expect(linkTone([], uav({ telemetryActive: false }), true)).toBe("warn");
  });

  it("says when a UAVcast link answers but no telemetry arrives", () => {
    const quiet = linkSummary(uav({ rttMs: 302, telemetryActive: false }));
    expect(quiet.noTelemetry).toBe(true);
    expect(quiet.tone).toBe("warn");
    expect(quiet.link).toBe("Direct · 302 ms");
    expect(quiet.text).toBe("Direct · 302 ms · No telemetry");

    const live = linkSummary(uav({ rttMs: 302 }));
    expect(live.noTelemetry).toBe(false);
    expect(live.text).toBe("Direct · 302 ms");
    expect(live.tone).toBe("ok");

    // Still waiting for approval: no telemetry is expected, not news.
    expect(linkSummary(uav({ access: "pending", telemetryActive: false })).noTelemetry).toBe(false);
  });

  it("counts links and vehicles apart in the header", () => {
    const t = i18n.t.bind(i18n);
    // Two UAVcast boards with no flight controller: two links, no vehicle.
    expect(summaryTitle(t, false, 2, 0)).toBe("Connected · 2 links · 0 vehicles");
    expect(summaryTitle(t, false, 2, 1)).toBe("Connected · 2 links · 1 vehicle");
    expect(summaryTitle(t, false, 1, 0)).toBe("Connected");
    expect(summaryTitle(t, false, 1, 3)).toBe("Connected · 3 vehicles");
  });

  it("names the route so it can be coloured", () => {
    expect(linkSummary(uav()).path).toBe("direct");
    expect(linkSummary(uav()).pathLabel).toBe("Direct");
    expect(linkSummary(uav({ path: "relay" })).path).toBe("relay");
    expect(linkSummary(uav({ access: "pending" })).path).toBe(null);
  });

  it("drops the latency once the link to the drone is gone", () => {
    const gone = linkSummary(uav({ state: "connecting", path: null, rttMs: null, telemetryActive: false }));
    expect(gone.text).not.toContain("ms");
    expect(gone.noTelemetry).toBe(false);
  });

  it("filters by link and mode", () => {
    expect(linkMatches("", "x", [], "")).toBe(true);
    expect(linkMatches("com5", "serial:COM5:115200", [], "COM5 · 115200 baud")).toBe(true);
    expect(linkMatches("loiter", "udpin:0.0.0.0:14550", [{ sysid: 4, mode: "LOITER" }], "UDP")).toBe(true);
    expect(linkMatches("auto", "udpin:0.0.0.0:14550", [{ sysid: 4, mode: "LOITER" }], "UDP")).toBe(false);
  });
});

describe("connections filter", () => {
  it("applies only while its box shows (five links or more)", () => {
    expect(activeFilter("14550", 5)).toBe("14550");
    expect(activeFilter("14550", 4)).toBe("");
    expect(activeFilter("", 9)).toBe("");
  });
});
