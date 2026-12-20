// Stop and Restart put the SIM_* values the app changed back first: SITL
// keeps parameters, so the next run would boot with GPS off or a storm.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { cmd: string; args: unknown }[] = [];
let readDelay = 0;
let oldGps = true;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    if (cmd === "sitl_params_read") {
      if (readDelay) await new Promise((ok) => setTimeout(ok, readDelay));
      return [{ name: "SIM_GPS_DISABLE", value: oldGps ? 1 : null }, { name: "SIM_BATT_VOLTAGE", value: 12.6 }];
    }
    if (cmd === "sitl_params_write") return (args as { values: [string, number][] }).values.map(([name, value]) => ({ name, value }));
    // What runs: the drawer's list until a Stop went through.
    if (cmd === "sitl_list") return calls.some((c) => c.cmd === "sitl_stop") ? [] : (await import("./sitl")).useSim.getState().running;
    if (cmd === "sitl_restart") return { instance: 0, sysid: 2, url: "tcpout:127.0.0.1:5760", model: "quad", autopilot: "ardupilot", alive: true, pid: 2 };
    return undefined;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./offline", () => ({ groundElevation: async () => 10 }));
const order: string[] = [];
vi.mock("./core", () => ({
  core: {
    connect: async () => {},
    addLink: async () => {},
    removeLink: async () => void order.push("removeLink"),
    disconnect: async () => {},
  },
  onCoreEvent: () => () => {},
  subscribeFleet: () => () => {},
}));

import { fleetLive } from "./fleet";
import { restartSim, stopSim, useSim, type SimInstance } from "./sitl";
import { simIdentity, useSimFaultPrefs, useSimFaults } from "./simFaults";

const sim = { instance: 0, sysid: 2, url: "tcpout:127.0.0.1:5760", model: "quad", autopilot: "ardupilot", alive: true, pid: 1 } as unknown as SimInstance;

beforeEach(() => {
  calls.length = 0;
  readDelay = 0;
  oldGps = true;
  order.length = 0;
  useSim.setState({ running: [sim] });
  fleetLive.vehicles = [{ sysid: 2, link: sim.url, firmware: "ardupilot", armed: false, lat: 60 } as never];
  useSimFaults.setState({ faults: { 0: [{ id: "gpsLoss", opts: {} as never, state: "on", at: 0, lasts: 0 }] }, ctx: {} });
  useSimFaultPrefs.getState().set({ left: { [simIdentity(sim)]: ["SIM_GPS_DISABLE", "SIM_WIND_SPD"] } });
});

const writes = () => calls.filter((c) => c.cmd === "sitl_params_write").map((c) => (c.args as { values: [string, number][] }).values);

describe("simulator failures on Stop and Restart", () => {
  it("puts GPS and wind back before the simulator stops, while its link still answers", async () => {
    expect(await stopSim(0)).toBe(true);
    expect(writes()).toEqual([[["SIM_GPS_DISABLE", 0], ["SIM_WIND_SPD", 0]]]);
    // Written before its link was closed.
    const writeAt = calls.findIndex((c) => c.cmd === "sitl_params_write");
    const stopAt = calls.findIndex((c) => c.cmd === "sitl_stop");
    expect(writeAt).toBeGreaterThanOrEqual(0);
    expect(writeAt).toBeLessThan(stopAt);
    expect(order).toEqual(["removeLink"]);
    expect(useSimFaultPrefs.getState().left[simIdentity(sim)]).toBeUndefined();
    expect(useSimFaults.getState().faults[0]).toBeUndefined();
  });

  it("restarts the same vehicle without the failures", async () => {
    expect(await restartSim(0)).toBe(true);
    expect(writes()).toEqual([[["SIM_GPS_DISABLE", 0], ["SIM_WIND_SPD", 0]]]);
    expect(calls.findIndex((c) => c.cmd === "sitl_params_write")).toBeLessThan(calls.findIndex((c) => c.cmd === "sitl_restart"));
    expect(useSimFaultPrefs.getState().left[simIdentity(sim)]).toBeUndefined();
  });

  it("stops anyway when the simulator doesn't answer, keeping the leftovers for next time", async () => {
    fleetLive.vehicles = [];
    expect(await stopSim(0)).toBe(true);
    expect(writes()).toEqual([]);
    expect(calls.some((c) => c.cmd === "sitl_stop")).toBe(true);
    expect(useSimFaultPrefs.getState().left[simIdentity(sim)]).toEqual(["SIM_GPS_DISABLE", "SIM_WIND_SPD"]);
  });

  it("forgets only what it put back: a name this build doesn't know stays", async () => {
    // A newer SITL has no SIM_GPS_DISABLE: only the wind can be put back now.
    oldGps = false;
    expect(await stopSim(0)).toBe(true);
    expect(writes()).toEqual([[["SIM_WIND_SPD", 0]]]);
    expect(useSimFaultPrefs.getState().left[simIdentity(sim)]).toEqual(["SIM_GPS_DISABLE"]);
  });

  it("writes nothing when the simulator answers after the deadline", async () => {
    vi.useFakeTimers();
    try {
      readDelay = 10_000;
      const done = stopSim(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await done).toBe(true);
      // Meanwhile it was restarted as another process with the same instance.
      useSim.setState({ running: [{ ...sim, pid: 99 }] });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes()).toEqual([]);
      expect(useSimFaultPrefs.getState().left[simIdentity(sim)]).toEqual(["SIM_GPS_DISABLE", "SIM_WIND_SPD"]);
      expect(useSimFaults.getState().ctx[0]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts every simulator back at once on Stop all, within one deadline", async () => {
    vi.useFakeTimers();
    try {
      readDelay = 60_000;
      const sims = [0, 1, 2, 3].map((i) => ({ ...sim, instance: i, sysid: i + 2, url: `tcpout:127.0.0.1:${5760 + 10 * i}`, pid: i + 1 }) as SimInstance);
      useSim.setState({ running: sims });
      fleetLive.vehicles = sims.map((x) => ({ sysid: x.sysid, link: x.url, firmware: "ardupilot", lat: 60 }) as never);
      useSimFaultPrefs.getState().set({ left: Object.fromEntries(sims.map((x) => [simIdentity(x), ["SIM_WIND_SPD"]])) });
      const done = stopSim();
      await vi.advanceTimersByTimeAsync(4_500);
      expect(await done).toBe(true);
      expect(calls.some((c) => c.cmd === "sitl_stop")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
