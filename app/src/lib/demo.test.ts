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
import { useSavedFleets } from "./savedFleets";
import { activeRows, groupRows, useMessageLog } from "./messageLog";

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

  it("takes a second press while it starts for the same one", async () => {
    let up = () => {};
    h.core.startDemoMode.mockImplementationOnce(() => new Promise<void>((done) => (up = done)));
    const first = startDemoMode();
    expect(await startDemoMode()).toBe(false);
    up();
    expect(await first).toBe(true);
    expect(h.core.startDemoMode).toHaveBeenCalledTimes(1);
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

  beforeEach(() => {
    wireDemo();
    h.core.startDemoMode.mockReset().mockResolvedValue(undefined);
  });

  it("brings back every drone that was connected before it", async () => {
    const [osprey, kestrel] = ["tcpout:10.0.0.1:5760", "tcpout:10.0.0.2:5760"];
    const addLink = vi.fn(async () => {});
    const autoConnect = vi.fn(async () => ({ url: osprey, found: true, superseded: false }));
    Object.assign(h.core, { addLink, autoConnect, linkInfo: vi.fn(async () => ({ connected: true, demo: false, url: osprey, links: [osprey, kestrel], simLinks: [] })) });
    useSavedFleets.getState().set({ lastOpen: [osprey, kestrel] });
    useApp.getState().set({ connected: true, demo: true, searching: false });
    await stopDemoMode();
    await vi.waitFor(() => expect(addLink).toHaveBeenCalledWith(kestrel));
    expect(autoConnect).toHaveBeenCalledWith(osprey);
    await vi.waitFor(() => expect(useSavedFleets.getState().lastOpen).toEqual([osprey, kestrel]));
  });

  it("takes the demo's own warnings with it, so none stays under Active now", async () => {
    useMessageLog.setState({ app: [] });
    const log = useMessageLog.getState();
    log.add({ severity: 4, text: "Real link lost", source: "app", sysid: null, at: Date.now() - 60_000 });
    useApp.getState().set({ connected: false, demo: false });
    expect(await startDemoMode()).toBe(true);
    log.add({ severity: 2, text: "Traffic warning: LNOHX, 1.40 km, +30 m", source: "alert", sysid: null });
    await stopDemoMode();
    const app = useMessageLog.getState().app;
    const texts = app.map((i) => i.text);
    expect(texts).toContain("Real link lost");
    expect(texts.filter((x) => x.startsWith("Traffic"))).toEqual([]);
    expect(activeRows(groupRows(app, true, 120_000), Date.now()).filter((r) => r.item.text.startsWith("Traffic"))).toEqual([]);
  });

  it("a demo the app found running (--demo-mode) and a Connect that ends it", () => {
    useMessageLog.setState({ app: [] });
    useApp.getState().set({ connected: false, demo: false });
    // startBridge adopts the core's demo without startSim.
    useApp.getState().set({ connected: true, demo: true });
    useMessageLog.getState().add({ severity: 4, text: "Traffic: LNOHA, 2.87 km, +7 m", source: "alert", sysid: null });
    // A real link opened from Connections: no demo-ended event.
    useApp.getState().set({ demo: false, linkUrl: "tcp:127.0.0.1:5760" });
    useMessageLog.getState().add({ severity: 4, text: "Real vehicle warning", source: "app", sysid: null });
    expect(useMessageLog.getState().app.map((i) => i.text)).toEqual(["Real vehicle warning"]);
  });

  it("also when a real vehicle ends it", async () => {
    useMessageLog.setState({ app: [] });
    useApp.getState().set({ connected: false, demo: false });
    expect(await startDemoMode()).toBe(true);
    useMessageLog.getState().add({ severity: 4, text: "Traffic: LNOHA, 2.87 km, +7 m", source: "alert", sysid: null });
    h.ended?.({ reason: "vehicle", url: "udpin:0.0.0.0:14550", error: null });
    expect(useMessageLog.getState().app.map((i) => i.text)).toEqual([]);
  });
});
