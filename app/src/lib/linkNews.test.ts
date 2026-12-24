import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The core's events, captured so the test can send them in the order the core does.
const handlers: Record<string, ((e: { payload: unknown }) => void)[]> = {};
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "link_info" ? { connected: true, url: "udpin:0.0.0.0:14550", demo: false, vehicle: true } : ["set_paired", "subscribe_fleet"].includes(cmd) ? undefined : [])),
  Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    (handlers[name] ??= []).push(cb);
    return () => {};
  }),
  emit: vi.fn(async () => {}),
  emitTo: vi.fn(async () => {}),
}));
vi.stubGlobal("window", globalThis);

import { startBridge } from "./actions";
import { startFleetBridge } from "./fleet";
import { activeRows, groupRows, useMessageLog } from "./messageLog";
import { useApp } from "./store";

const send = async (payload: Record<string, unknown>) => {
  for (const h of handlers.core) h({ payload });
  await new Promise((r) => setTimeout(r, 0));
};
const popups = () => useApp.getState().toasts.map((x) => x.text);
const lost = async (sysid: number) => {
  await send({ type: "fleetLink", sysid, health: "lost", age_ms: 5000 });
};
const back = async (sysid: number) => {
  await send({ type: "fleetLink", sysid, health: "ok", age_ms: 0 });
};
const found = { type: "vehicleFound", compid: 1, firmware: "ardupilot", class: "multirotor" };

beforeAll(async () => {
  await startBridge();
  await startFleetBridge();
  await send({ ...found, sysid: 1 });
});
beforeEach(() => {
  useApp.setState({ toasts: [] });
  useMessageLog.setState({ app: [] });
});

describe("one lost link is told once", () => {
  it("for the active vehicle, both when it goes and when it is back", async () => {
    await lost(1);
    await send({ type: "vehicleLost", sysid: 1, gone: false });
    expect(popups()).toHaveLength(1);
    expect(popups()[0]).toContain("1: link lost");
    expect(useMessageLog.getState().app).toMatchObject([{ sysid: 1, linkLoss: "now" }]);
    expect(useApp.getState().vehicleLost).toBe(true);

    useApp.setState({ toasts: [] });
    await back(1);
    await send({ ...found, sysid: 1 });
    expect(popups()).toHaveLength(1);
    expect(popups()[0]).toContain("1: link back");
    expect(useApp.getState().vehicleLost).toBe(false);
    // Listed, but over: it isn't current again when the drone is disconnected right after.
    const app = useMessageLog.getState().app;
    expect(app).toMatchObject([{ sysid: 1, linkLoss: "over" }]);
    expect(activeRows(groupRows(app, true, 120_000), Date.now())).toEqual([]);
  });

  it("still says it when the fleet doesn't, such as a link that failed", async () => {
    await send({ type: "fleetLeft", sysid: 1 });
    await send({ type: "vehicleLost", sysid: 1, gone: false });
    expect(popups()).toEqual(["Vehicle lost"]);
    useApp.setState({ toasts: [] });
    await send({ ...found, sysid: 1 });
    expect(popups()).toEqual([expect.stringContaining("Vehicle found")]);
  });

  it("still names another kind of vehicle that comes back on the same id", async () => {
    await lost(1);
    await send({ type: "vehicleLost", sysid: 1, gone: false });
    useApp.setState({ toasts: [] });
    await back(1);
    await send({ ...found, sysid: 1, class: "plane" });
    expect(popups().some((x) => x.includes("Vehicle found"))).toBe(true);
  });
});
