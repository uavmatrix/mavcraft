import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { Telemetry } from "./core";
import { clearLiveVehicle, live } from "./store";

// What the bridge runs on linkClosed and vehicleLost { gone } (actions.ts).
describe("clearLiveVehicle", () => {
  it("clears telemetry and the trail, and bumps the trail revision so the maps take the icon off", () => {
    live.t = { sysid: 1, has_position: true, lat: -35.36, lon: 149.16, mode: "STABILIZE" } as Telemetry;
    live.trail = [
      [-35.36, 149.16],
      [-35.361, 149.161],
    ];
    const rev = live.trailRev;
    clearLiveVehicle();
    expect(live.t).toBeNull();
    expect(live.trail).toEqual([]);
    // FlyMap removes the vehicle only when the revision moves with no telemetry.
    expect(live.trailRev).toBe(rev + 1);
  });
});
