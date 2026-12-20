// Stop and Restart put the SIM_* values the app changed back first: SITL
// keeps parameters, so the next run would boot with GPS off or a storm.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { cmd: string; args: unknown }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    if (cmd === "sitl_params_read") return [{ name: "SIM_GPS_DISABLE", value: 1 }, { name: "SIM_BATT_VOLTAGE", value: 12.6 }];
    if (cmd === "sitl_params_write") return (args as { values: [string, number][] }).values.map(([name, value]) => ({ name, value }));
    if (cmd === "sitl_list") return [];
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
});
