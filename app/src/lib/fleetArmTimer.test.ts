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
import { armTimer } from "./instruments";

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
    expect(armTimer({ sysid: 7, armed: false }, 500_000)).toBe(60);
  });
});
