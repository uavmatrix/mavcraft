// A failure set to start later that can't start (the simulator stopped
// answering) goes away with a message, instead of a row stuck at
// "starts in 0 s"; a failed settings read says so too.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let readFails = false;
let readDelay = 0;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    if (cmd === "sitl_params_read") {
      if (readDelay) await new Promise((ok) => setTimeout(ok, readDelay));
      if (readFails) throw "Replaying";
      return [{ name: "SIM_GPS_DISABLE", value: 0 }, { name: "SIM_BATT_VOLTAGE", value: 12.6 }];
    }
    if (cmd === "sitl_params_write") return (args as { values: [string, number][] }).values.map(([name, value]) => ({ name, value }));
    return undefined;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

import { fleetLive } from "./fleet";
import { useApp } from "./store";
import { useSim, type SimInstance } from "./sitl";
import { FAULT_DEFAULTS, injectFault, useSimFaults } from "./simFaults";

const sim = { instance: 0, sysid: 2, url: "tcpout:127.0.0.1:5760", model: "quad", autopilot: "ardupilot", alive: true, pid: 1 } as unknown as SimInstance;
const toasts: [string, string][] = [];

beforeEach(() => {
  vi.useFakeTimers();
  readFails = false;
  readDelay = 0;
  toasts.length = 0;
  useApp.setState({ toast: ((kind: string, text: string) => void toasts.push([kind, text])) as never });
  useSim.setState({ running: [sim] });
  fleetLive.vehicles = [{ sysid: 2, link: sim.url, firmware: "ardupilot", lat: 60 } as never];
  useSimFaults.setState({ faults: {}, ctx: {} });
});
afterEach(() => vi.useRealTimers());

const rows = () => useSimFaults.getState().faults[0] ?? [];

describe("a failure set to start later", () => {
  it("turns on when its time comes", async () => {
    await injectFault(sim, "gpsLoss", FAULT_DEFAULTS, 5);
    expect(rows().map((f) => f.state)).toEqual(["pending"]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(rows().map((f) => f.state)).toEqual(["on"]);
  });

  it("goes away with a message when the simulator stopped answering meanwhile", async () => {
    await injectFault(sim, "gpsLoss", FAULT_DEFAULTS, 5);
    fleetLive.vehicles = [];
    await vi.advanceTimersByTimeAsync(5000);
    expect(rows()).toEqual([]);
    // Instance 0 is "Sim 1" in the fleet, whatever its system id.
    expect(toasts).toEqual([["warn", "Sim 1: GPS lost not injected, the simulator isn't answering"]]);
  });

  it("says why when reading the simulator's settings fails, and leaves no row", async () => {
    readFails = true;
    await injectFault(sim, "gpsLoss", FAULT_DEFAULTS, 0);
    expect(rows()).toEqual([]);
    expect(toasts[0][0]).toBe("error");
    expect(toasts[0][1]).toContain("Could not change the simulator");
  });

  it("keeps a newer waiting row when an older start fails meanwhile", async () => {
    readFails = true;
    readDelay = 2000;
    await injectFault(sim, "gpsLoss", FAULT_DEFAULTS, 1);
    // Its time comes; the settings read is slow...
    await vi.advanceTimersByTimeAsync(1000);
    // ...and the user sets it again to start in 10 s.
    await injectFault(sim, "gpsLoss", FAULT_DEFAULTS, 10);
    const newer = rows()[0];
    await vi.advanceTimersByTimeAsync(2000);
    expect(rows()).toEqual([newer]);
    expect(newer.state).toBe("pending");
  });
});
