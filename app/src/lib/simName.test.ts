// A running simulator is called the same everywhere (Simulator drawer, the
// failure picker and toasts) as in the Fleet panel: "Sim 2" from its
// instance, or the name the user gave it. Never "Sim 3" from its MAVLink id.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./core", () => ({
  core: {},
  onCoreEvent: () => () => {},
  subscribeFleet: () => () => {},
}));
vi.mock("./offline", () => ({ groundElevation: async () => 10 }));

import { DEFAULT_SETTINGS, useApp } from "./store";
import { useFleet, vehicleName } from "./fleet";
import type { FleetVehicle } from "./core";
import { simName } from "./sitl";
import { simLinks } from "./simLinks";

const sim = (sysid: number, port: number) => ({ sysid, link: `tcpout:127.0.0.1:${port}`, active: false, class: "multirotor", sim: true }) as unknown as FleetVehicle;

beforeEach(() => {
  simLinks.clear();
  useApp.setState({ settings: { ...DEFAULT_SETTINGS, vehicleMeta: { 1: { name: "DF3" } } } } as never);
  useFleet.setState({ vehicles: [] });
});

describe("simName", () => {
  it("matches the fleet name, not the sysid", () => {
    // Sysid 1 is the user's real drone, so the sims got ids 2 and 3.
    useFleet.setState({ vehicles: [sim(2, 5760), sim(3, 5770)] });
    expect(simName({ instance: 0, sysid: 2 })).toBe("Sim 1");
    expect(simName({ instance: 1, sysid: 3 })).toBe("Sim 2");
    expect(simName({ instance: 1, sysid: 3 })).toBe(vehicleName(3));
  });

  it("uses the instance before the simulator has joined the fleet", () => {
    expect(simName({ instance: 1, sysid: 3 })).toBe("Sim 2");
  });

  it("keeps a name the user gave the simulator", () => {
    useApp.getState().setSettings({ vehicleMeta: { "3@tcpout:127.0.0.1:5770": { name: "Test bird" } } });
    expect(simName({ instance: 1, sysid: 3 })).toBe("Test bird");
    useFleet.setState({ vehicles: [sim(3, 5770)] });
    expect(simName({ instance: 1, sysid: 3 })).toBe("Test bird");
  });
});
