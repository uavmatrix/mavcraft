import { describe, expect, it } from "vitest";
import "../i18n";
import { linkKind, linkMatches, linkText, linkTone } from "./ConnectionList";
import type { UavLink } from "../lib/uavlink";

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

  it("shows the worst state of a link", () => {
    expect(linkTone([{ health: "ok" }], undefined, false)).toBe("ok");
    expect(linkTone([], undefined, false)).toBe("warn");
    expect(linkTone([{ health: "ok" }, { health: "lost" }], undefined, false)).toBe("bad");
    expect(linkTone([{ health: "ok" }], uav({ access: "pending" }), true)).toBe("warn");
    expect(linkTone([], uav({ access: "denied" }), true)).toBe("bad");
    expect(linkTone([{ health: "ok" }], uav(), true)).toBe("ok");
  });

  it("filters by link and mode", () => {
    expect(linkMatches("", "x", [], "")).toBe(true);
    expect(linkMatches("com5", "serial:COM5:115200", [], "COM5 · 115200 baud")).toBe(true);
    expect(linkMatches("loiter", "udpin:0.0.0.0:14550", [{ sysid: 4, mode: "LOITER" }], "UDP")).toBe(true);
    expect(linkMatches("auto", "udpin:0.0.0.0:14550", [{ sysid: 4, mode: "LOITER" }], "UDP")).toBe(false);
  });
});
