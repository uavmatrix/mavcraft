import { describe, expect, it } from "vitest";
import type { Directory, DirectoryVehicle } from "../fleetDirectory";
import { nameOf, resolveVehicle, vehicleRows } from "./vehicles";

const veh = (sysid: number, name: string, over: Partial<DirectoryVehicle> = {}): DirectoryVehicle => ({
  sysid,
  compid: 1,
  name,
  aliases: [],
  link: `uavlink:${sysid}`,
  linkLabel: `UAVcast · ${name}`,
  active: false,
  health: "ok",
  ageMs: 100,
  firmware: "ardupilot",
  class: "copter",
  armed: false,
  airborne: false,
  mode: "STABILIZE",
  sim: false,
  highLatency: false,
  batteryRemaining: 80,
  gpsFix: 3,
  gpsSats: 12,
  hasPosition: true,
  lat: 59,
  lon: 10,
  altRel: 0,
  ...over,
});

// Four UAVcast drones like a real fleet: one shown, one other online, one with a lost link,
// one link open with nothing heard, and drones from earlier that aren't connected.
const dir: Directory = {
  vehicles: [
    veh(4, "David PI5", { active: true, aliases: ["DF4"] }),
    veh(1, "DF3", { firmware: "px4", flavor: "acfly", aliases: ["Bernt DF3"] }),
    veh(3, "Egeland", { class: "plane", health: "lost", ageMs: 12_000, aliases: ["DF1"] }),
  ],
  links: [
    { url: "uavlink:4", name: "David PI5", label: "UAVcast · David PI5", open: true },
    { url: "uavlink:9", name: "Hangar", boardName: "DF9", label: "UAVcast · Hangar", open: true },
    { url: "uavlink:7", name: "Sørlandet", label: "UAVcast · Sørlandet", open: false },
  ],
  vehicleNames: { 4: "David PI5", 12: "Old quad" },
  fleets: [{ name: "Field day", links: ["uavlink:3", "uavlink:7"] }],
};

describe("the drones the assistant knows", () => {
  const rows = vehicleRows(dir, { sysid: 4, firmware: "ardupilot", class: "copter", armed: false, mode: "STABILIZE" }, false);

  it("lists every drone by name with its state", () => {
    expect(rows.map((r) => [r.name, r.state, r.shown])).toEqual([
      ["David PI5", "online", true],
      ["DF3", "online", false],
      ["Egeland", "lost", false],
      ["Hangar", "no_vehicle_heard", false],
      ["Sørlandet", "not_connected", false],
      ["Old quad", "not_connected", false],
    ]);
    expect(rows.find((r) => r.name === "Egeland")).toMatchObject({ sysid: 3, status: expect.stringMatching(/link lost.*12 s/), fleets: ["Field day"] });
    expect(rows.find((r) => r.name === "Sørlandet")?.fleets).toEqual(["Field day"]);
    expect(rows.find((r) => r.name === "Hangar")?.aliases).toContain("DF9");
  });

  it("keeps live telemetry out unless it is shared", () => {
    expect(rows[0]).not.toHaveProperty("battery_pct");
    expect(vehicleRows(dir, null, true)[0]).toMatchObject({ battery_pct: 80, position: { lat: 59, lon: 10 } });
  });

  it("finds a drone by name in any case, by alias, by accents, by system id", () => {
    const name = (q: string) => {
      const r = resolveVehicle(rows, q);
      return "vehicle" in r ? r.vehicle.name : "none" in r ? null : "ambiguous";
    };
    expect(name("Egeland")).toBe("Egeland");
    expect(name("egeland")).toBe("Egeland");
    expect(name(" EGELAND ")).toBe("Egeland");
    expect(name("df1")).toBe("Egeland");
    expect(name("david pi5")).toBe("David PI5");
    expect(name("sorlandet")).toBe("Sørlandet");
    expect(name("4")).toBe("David PI5");
    expect(name("system 3")).toBe("Egeland");
    expect(name("#1")).toBe("DF3");
    expect(name("dav")).toBe("David PI5");
    expect(name("the Egeland drone")).toBe("Egeland");
    expect(name("Bergen")).toBeNull();
    // "DF5" is no drone, and not system 5 either.
    expect(name("DF5")).toBeNull();
  });

  it("asks which one when a name fits two connected drones", () => {
    const two = vehicleRows({ ...dir, vehicles: [veh(1, "Survey 1"), veh(2, "Survey 2")], links: [], vehicleNames: {} }, null, false);
    expect(resolveVehicle(two, "survey")).toMatchObject({ ambiguous: [{ name: "Survey 1" }, { name: "Survey 2" }] });
  });

  it("counts the shown vehicle before the fleet list has it", () => {
    const early = vehicleRows({ vehicles: [], links: [], vehicleNames: { 1: "Egeland" }, fleets: [] }, { sysid: 1, firmware: "ardupilot", class: "copter", armed: false, mode: "LOITER" }, false);
    expect(early).toEqual([expect.objectContaining({ name: "Egeland", sysid: 1, shown: true, state: "online" })]);
    expect(nameOf(early, 1)).toBe("Egeland");
    expect(nameOf(early, 9)).toBe("system 9");
  });
});

describe("names never land on another drone", () => {
  const rows = vehicleRows({ vehicles: [veh(40, "Copter 40"), veh(10, "DF10"), veh(50, "DF50")], links: [], vehicleNames: {}, fleets: [] }, null, false);
  const name = (q: string) => {
    const r = resolveVehicle(rows, q);
    return "vehicle" in r ? r.vehicle.name : "none" in r ? null : "ambiguous";
  };

  it("a system id that isn't there matches nothing, not system 40", () => {
    expect(name("4")).toBeNull();
    expect(name("copter 4")).toBeNull();
    expect(name("system 40")).toBe("Copter 40");
  });

  it("a number in a name never runs on into a longer one", () => {
    expect(name("DF1")).toBeNull();
    expect(name("DF5")).toBeNull();
    expect(name("df10")).toBe("DF10");
    expect(name("arm df50 now")).toBe("DF50");
    expect(name("copter")).toBe("Copter 40");
  });

  it("only starts of words match a part of a name", () => {
    const r = vehicleRows({ vehicles: [veh(1, "Egeland")], links: [], vehicleNames: {}, fleets: [] }, null, false);
    expect("vehicle" in resolveVehicle(r, "gel")).toBe(false);
    expect("vehicle" in resolveVehicle(r, "ege")).toBe(true);
  });
});
