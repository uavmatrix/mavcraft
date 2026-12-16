import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  ended: null as null | ((e: { reason: string; url: string; error: string | null }) => void),
  core: { disconnect: vi.fn(async () => {}), startDemoMode: vi.fn(async (_listen?: string) => {}) },
}));
vi.mock("./core", () => ({
  core: h.core,
  inTauri: false,
  isCoreError: () => false,
  onCoreEvent: vi.fn(),
  subscribeTelemetry: vi.fn(),
  onDemoEnded: (cb: typeof h.ended) => {
    h.ended = cb;
    return Promise.resolve(() => {});
  },
}));

// The node test runner has no localStorage: a small one, shared like the windows' storage.
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
});

import { useApp } from "./store";
import { startDemoMode, stopDemoMode, userDisconnected, wireDemo } from "./demo";
import { useFleet } from "./fleet";
import { EMPTY, useResume } from "./missionResume";

describe("demo mode and a vehicle still sending on the usual port", () => {
  beforeEach(() => {
    wireDemo();
    store.clear();
    h.core.startDemoMode.mockReset().mockResolvedValue(undefined);
    useApp.getState().set({ connected: false, demo: false });
    useApp.getState().setSettings({ lastLink: "udpin:0.0.0.0:14550" });
    useApp.getState().set({ linkUrl: "udpin:0.0.0.0:14550" });
  });

  it("watches the last UDP link for a real vehicle", async () => {
    // A real link opened earlier clears any Disconnect.
    useApp.getState().set({ connected: true, demo: false });
    useApp.getState().set({ connected: false });
    await startDemoMode();
    expect(h.core.startDemoMode).toHaveBeenCalledWith("udpin:0.0.0.0:14550");
    expect(useApp.getState().demo).toBe(true);
  });

  it("doesn't watch the link the user just disconnected", async () => {
    useApp.getState().set({ connected: true, demo: false });
    userDisconnected();
    useApp.getState().set({ connected: false });
    await startDemoMode();
    expect(h.core.startDemoMode).toHaveBeenCalledWith(undefined);
    // Until a real link opens again.
    useApp.getState().set({ demo: false, connected: false });
    useApp.getState().set({ connected: true });
    useApp.getState().set({ connected: false });
    await startDemoMode();
    expect(h.core.startDemoMode).toHaveBeenLastCalledWith("udpin:0.0.0.0:14550");
  });

  it("a log replay doesn't count as a real link opening again", async () => {
    useApp.getState().set({ connected: true, demo: false, linkUrl: "udpin:0.0.0.0:14550" });
    userDisconnected();
    useApp.getState().set({ connected: false });
    useApp.getState().set({ connected: true, linkUrl: "replay:C:/logs/a.tlog" });
    useApp.getState().set({ connected: false });
    await startDemoMode();
    expect(h.core.startDemoMode).toHaveBeenCalledWith(undefined);
  });

  it("a Disconnect in another window counts too", async () => {
    // What userDisconnected() in a pop-out leaves in the shared storage.
    localStorage.setItem("mvx.demo.userLeftLink", "1");
    await startDemoMode();
    expect(h.core.startDemoMode).toHaveBeenCalledWith(undefined);
  });

  it("stays out of demo when a vehicle took over while it was starting", async () => {
    useApp.getState().set({ connected: true, demo: false });
    useApp.getState().set({ connected: false });
    h.core.startDemoMode.mockImplementation(async () => {
      h.ended?.({ reason: "vehicle", url: "udpin:0.0.0.0:14550", error: null });
    });
    expect(await startDemoMode()).toBe(false);
    expect(useApp.getState().demo).toBe(false);
  });
});

describe("stopping the demo", () => {
  it("forgets the demo drones' resume offers, even though the disconnect clears the fleet", async () => {
    const rec = { ...EMPTY, stoppedAt: 3, stoppedBy: "RTL", at: Date.now() };
    useResume.getState().set({ records: { "1": rec, "2": rec, "3": rec, "9": rec } });
    useFleet.setState({ vehicles: [{ sysid: 2 }, { sysid: 3 }] as never });
    useApp.getState().set({ demo: true, connected: true, t: { sysid: 1 } as never });
    // The real disconnect empties the fleet and the telemetry before it returns.
    h.core.disconnect.mockImplementationOnce(async () => {
      useFleet.setState({ vehicles: [] });
      useApp.getState().set({ t: null });
    });
    await stopDemoMode();
    expect(Object.keys(useResume.getState().records)).toEqual(["9"]);
  });
});
