import { describe, expect, it, vi } from "vitest";

let push: ((list: unknown[]) => void) | null = null;
vi.mock("./core", () => ({
  // Every core call the bridge makes on start answers with nothing.
  core: new Proxy({}, { get: () => () => Promise.resolve([]) }),
  inTauri: false,
  onCoreEvent: vi.fn(async () => () => {}),
  subscribeFleet: vi.fn(async (f: (list: unknown[]) => void) => {
    push = f;
    return () => {};
  }),
}));

import { startFleetBridge } from "./fleet";
import { armTime } from "./instruments";

describe("armed timer", () => {
  it("follows arming from fleet updates while no Clock gadget draws", async () => {
    await startFleetBridge(true);
    const now = vi.spyOn(performance, "now");
    const v = (armed: boolean) => ({ sysid: 7, armed, active: true, has_position: false });
    now.mockReturnValue(10_000);
    push!([v(true)]);
    now.mockReturnValue(70_000);
    push!([v(false)]);
    now.mockRestore();
    // A Clock drawn long after the disarm still shows the 60 s flight, not the time since arming.
    expect(armTime(7, 500_000)).toBe(60);
    // Reading never restarts it, whatever the Clock's own telemetry still says.
    expect(armTime(7, 600_000)).toBe(60);
  });

  it("goes on in a window opened in flight", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) });
    const epoch = vi.spyOn(Date, "now");
    const v = (armed: boolean) => ({ sysid: 8, armed });
    // The main window, open for 1000 s. What the last session left is not of this flight.
    kept.set("mavcraft.armTimers", '{"8":{"since":1,"total":0}}');
    vi.resetModules();
    const main = await import("./instruments");
    main.shareArmTimers();
    epoch.mockReturnValue(5_000_000);
    main.armTimer(v(true), 1_000_000);
    // Two minutes later the Clock goes to its own window, whose clock starts at 0.
    epoch.mockReturnValue(5_120_000);
    vi.resetModules();
    const board = await import("./instruments");
    expect(board.armTimer(v(true), 500)).toBe(120);
    // Landed: a window opened after it shows the flight, too.
    main.armTimer(v(false), 1_120_000);
    expect(board.armTimer(v(false), 500)).toBe(120);
    vi.resetModules();
    const later = await import("./instruments");
    expect(later.armTimer(v(false), 300)).toBe(120);
    epoch.mockRestore();
    vi.unstubAllGlobals();
  });
});
