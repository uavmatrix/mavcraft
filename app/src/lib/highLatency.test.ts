import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import { formatBytes, hlState, hlToast, isHighLatency, setHighLatency, startHighLatency, toggleHighLatency } from "./highLatency";
import type { FleetVehicle, HighLatencyLink, Telemetry } from "./core";
import { useFleet } from "./fleet";
import { activeRows, endLinkLoss, groupRows, useMessageLog } from "./messageLog";
import { answer, useConfirm } from "./safety";
import { useApp } from "./store";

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

  it("asks before marking the link of an armed vehicle, and only then", async () => {
    const url = "tcpout:127.0.0.1:5760";
    const on = (armed: boolean) => useFleet.setState({ vehicles: [{ sysid: 1, link: url, armed } as FleetVehicle, { sysid: 2, link: "udpin:0.0.0.0:14551", armed: true } as FleetVehicle] });
    // The armed vehicle is on another link: marked at once.
    on(false);
    expect(await toggleHighLatency(url)).toBe(true);
    expect(isHighLatency(url)).toBe(true);
    expect(useConfirm.getState().pending).toBeNull();
    // Unmarking brings the heartbeat back: never asked.
    on(true);
    expect(await toggleHighLatency(url)).toBe(true);
    expect(isHighLatency(url)).toBe(false);
    // Armed on this link: nothing changes until the user says so.
    const cancelled = toggleHighLatency(url);
    expect(useConfirm.getState().pending).toMatchObject({ key: "satelliteLinkArmed", danger: true });
    expect(isHighLatency(url)).toBe(false);
    answer(false);
    expect(await cancelled).toBe(false);
    expect(isHighLatency(url)).toBe(false);
    const confirmed = toggleHighLatency(url);
    answer(true);
    expect(await confirmed).toBe(true);
    expect(isHighLatency(url)).toBe(true);
    setHighLatency(url, false);
    useFleet.setState({ vehicles: [] });
  });

  it("formats byte counts", () => {
    expect(formatBytes(812)).toBe("812 B");
    expect(formatBytes(3420)).toBe("3.4 kB");
    expect(formatBytes(45_000)).toBe("45 kB");
    expect(formatBytes(1_230_000)).toBe("1.2 MB");
  });

  it("says what the link is doing", () => {
    expect(hlState(undefined, 0).key).toBe("standby");
    expect(hlState(link({}), 0).key).toBe("standby");
    expect(hlState(link({ active: true, hl2_age_ms: 4200 }), 1)).toEqual({ key: "active", s: 4 });
    expect(hlState(link({ active: false, hl2_age_ms: 90_000 }), 1).key).toBe("standby");
    // The vehicle is back on its main link, seconds after its last update over satellite.
    expect(hlState(link({ active: true, hl2_age_ms: 4200 }), 0).key).toBe("standby");
  });
});

describe("the satellite message", () => {
  it("is a current problem until the main link is back", () => {
    startHighLatency();
    const fleet = (health: "ok" | "lost", high_latency: boolean) => useFleet.setState({ vehicles: [{ sysid: 1, health, high_latency } as FleetVehicle, { sysid: 2, health: "ok", high_latency: false } as FleetVehicle] });
    const at = (high_latency: boolean, sysid = 1) => useApp.setState({ t: { sysid, high_latency } as Telemetry, telemetryStale: false, vehicleLost: false });
    const active = () => activeRows(groupRows(useMessageLog.getState().app, true, 60_000), Date.now()).map((r) => r.item.text);
    at(false);
    useApp.getState().toast("warn", "Copter 1: link lost", { sysid: 1, linkLoss: true });
    fleet("lost", false);
    at(true);
    fleet("lost", false);
    // Heard again, over satellite.
    fleet("ok", true);
    endLinkLoss(1);
    expect(active()).toEqual([i18n.t("highLatency.toastOn")]);
    // Also when the user is on another vehicle by the time the main link is back.
    at(false, 2);
    fleet("ok", true);
    expect(active()).toHaveLength(1);
    fleet("ok", false);
    expect(active()).toEqual([]);
    expect(useMessageLog.getState().app).toHaveLength(2);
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
