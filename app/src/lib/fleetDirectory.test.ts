import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false, onCoreEvent: vi.fn(), subscribeFleet: vi.fn() }));
vi.mock("./actions", () => ({ run: vi.fn(), errorText: (e: unknown) => String(e), loadProfile: vi.fn(), popAutopilot: vi.fn(), rememberLink: vi.fn() }));

import { useFleet } from "./fleet";
import { fleetDirectory } from "./fleetDirectory";
import { useSavedFleets } from "./savedFleets";
import { useApp } from "./store";
import type { FleetVehicle } from "./core";

const veh = (sysid: number, link: string, active = false) =>
  ({ sysid, compid: 1, link, active, health: "ok", age_ms: 0, firmware: "ardupilot", class: "copter", mode: "LOITER", armed: false, battery_remaining: 50 }) as unknown as FleetVehicle;

describe("the drone directory the assistant reads", () => {
  it("another link's name for the same id is no alias of a connected drone", () => {
    useApp.getState().setSettings({ uavcastDrones: [{ id: "df3", name: "DF3" }], linkNames: {}, vehicleMeta: { "1@uavlink:df3": { name: "DF3" } } });
    useSavedFleets.getState().set({ fleets: [] });
    useFleet.getState().set({ vehicles: [veh(1, "serial:COM5:115200", true)], links: ["serial:COM5:115200"] });
    const d = fleetDirectory();
    expect(d.vehicles[0].name).not.toBe("DF3");
    expect(d.vehicles[0].aliases).not.toContain("DF3");
    expect(d.vehicleNames[1]).toBeUndefined();
  });

  it("names connected drones, open links, and drones known only from settings or a saved fleet", () => {
    const s = useApp.getState();
    s.setSettings({
      uavcastDrones: [{ id: "aaa", name: "Egeland", boardName: "DF1" }],
      linkNames: { "udpin:0.0.0.0:14550": "Bench", "tcpout:10.0.0.9:5760": "Hangar" },
      vehicleMeta: { 7: { name: "Old quad" } },
    });
    useSavedFleets.getState().set({ fleets: [{ id: "f1", name: "Field day", links: ["uavlink:aaa", "uavlink:zzz", "udpin:0.0.0.0:14560"], drones: [{ id: "zzz", name: "Sørlandet" }], saved: 0 }] });
    useFleet.getState().set({ vehicles: [veh(4, "uavlink:aaa", true)], links: ["uavlink:aaa", "udpin:0.0.0.0:14550"] });
    const d = fleetDirectory();
    expect(d.vehicles.map((v) => [v.sysid, v.name, v.active, v.aliases])).toEqual([[4, "Egeland", true, ["DF1"]]]);
    const links = Object.fromEntries(d.links.map((l) => [l.url, [l.name, l.open]]));
    expect(links).toEqual({
      "uavlink:aaa": ["Egeland", true],
      "udpin:0.0.0.0:14550": ["Bench", true],
      "tcpout:10.0.0.9:5760": ["Hangar", false],
      // Only in a saved fleet (gone from the UAVcast list): still known by its saved name.
      "uavlink:zzz": ["Sørlandet", false],
    });
    // An unnamed link in a saved fleet isn't listed as a drone.
    expect(links["udpin:0.0.0.0:14560"]).toBeUndefined();
    expect(d.vehicleNames).toEqual({ 7: "Old quad" });
    expect(d.fleets).toEqual([{ name: "Field day", links: ["uavlink:aaa", "uavlink:zzz", "udpin:0.0.0.0:14560"] }]);
  });
});
