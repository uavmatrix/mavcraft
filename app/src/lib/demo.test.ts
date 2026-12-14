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

import { useApp } from "./store";
import { startDemoMode, userDisconnected, wireDemo } from "./demo";

describe("demo mode and a vehicle still sending on the usual port", () => {
  beforeEach(() => {
    wireDemo();
    h.core.startDemoMode.mockReset().mockResolvedValue(undefined);
    useApp.getState().set({ connected: false, demo: false });
    useApp.getState().setSettings({ lastLink: "udpin:0.0.0.0:14550" });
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
