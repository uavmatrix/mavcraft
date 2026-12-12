import { describe, expect, it } from "vitest";
import type { VehicleCommands } from "./core";
import { waitsForArming } from "./armIntent";
// Written by the core's own tests from its per-vehicle tables (autopilot.rs).
import table from "./vehicleCommands.fixture.json";

const cmds = (firmware: string, cls: string, vtol = "no") => table.find((r) => r.firmware === firmware && r.class === cls && r.vtol === vtol)!.commands as VehicleCommands;

describe("modes that do nothing while disarmed", () => {
  it("matches the core: TAKEOFF and the mission mode", () => {
    expect(waitsForArming(cmds("ardupilot", "plane"), "TAKEOFF")).toBe("takeoff");
    expect(waitsForArming(cmds("ardupilot", "plane"), "AUTO")).toBe("mission");
    expect(waitsForArming(cmds("ardupilot", "plane", "yes"), "TAKEOFF")).toBe("takeoff");
    expect(waitsForArming(cmds("ardupilot", "copter"), "AUTO")).toBe("mission");
    expect(waitsForArming(cmds("ardupilot", "copter"), "TAKEOFF")).toBeNull();
    expect(waitsForArming(cmds("px4", "copter"), "TAKEOFF")).toBe("takeoff");
    expect(waitsForArming(cmds("px4", "copter"), "MISSION")).toBe("mission");
  });

  it("never for other modes or unknown vehicles", () => {
    expect(waitsForArming(cmds("ardupilot", "plane"), "LOITER")).toBeNull();
    expect(waitsForArming(cmds("ardupilot", "copter"), "GUIDED")).toBeNull();
    expect(waitsForArming(cmds("generic", "copter"), "AUTO")).toBeNull();
    expect(waitsForArming(null, "AUTO")).toBeNull();
  });
});
