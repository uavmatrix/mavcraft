import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FleetVehicle } from "./core";
import table from "./vehicleCommands.fixture.json";

const invoke = vi.fn(async (..._a: unknown[]) => 1 as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));

const { runPlan, useFleet } = await import("./fleet");
const { planAction } = await import("./fleetPlan");

const plane = (firmware: "ardupilot" | "px4", mode: string) => {
  const k = table.find((r) => r.firmware === firmware && r.class === "plane" && r.vtol === "no")!;
  return { sysid: 1, firmware, class: "plane", vtol: "no", commands: k.commands, mode, armed: true, airborne: true, has_position: true, lat: 59.9, lon: 10.7, alt_rel: 60, health: "ok" } as unknown as FleetVehicle;
};

describe("the circle on the map", () => {
  const orbit = { lat: 59.901, lon: 10.7, radius: 120, clockwise: true, speed: 0, alt: 60, job: 1 };
  beforeEach(() => useFleet.setState({ orbits: {}, jobs: {} }));

  // The plane then loiters where it was, in the same mode as the orbit.
  it("goes when a plane that orbits is sent to another altitude", async () => {
    const v = plane("ardupilot", "GUIDED");
    useFleet.setState({ vehicles: [v], orbits: { 1: { ...orbit, mode: "GUIDED" } } });
    await runPlan(planAction("changeAlt", [v], { flyAlt: 90 }), true);
    expect(useFleet.getState().orbits).toEqual({});
  });

  it("goes when Pause stops a PX4 plane that orbits in Hold", async () => {
    const v = plane("px4", "HOLD");
    useFleet.setState({ vehicles: [v], orbits: { 1: { ...orbit, mode: "HOLD" } } });
    await runPlan(planAction("pause", [v]), true);
    expect(useFleet.getState().orbits).toEqual({});
  });
});
