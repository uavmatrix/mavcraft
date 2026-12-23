import { describe, expect, it } from "vitest";
import { commandDef, commandsFor, framesFor, paramField } from "./missionCommands";
import { isNavWithPosition, newWaypoint, withCommand } from "./mission";

describe("INAV mission catalog", () => {
  it("offers only what the INAV bridge can turn into waypoints", () => {
    expect(commandsFor("inav").map((c) => c.id).sort((a, b) => a - b)).toEqual([16, 19, 20, 21, 115, 177, 178, 195, 197]);
    expect(commandDef(22, "inav")).toBeUndefined();
    expect(commandDef(22)?.name).toBe("TAKEOFF");
    expect(commandsFor("ardupilot").length).toBeGreaterThan(30);
  });

  it("labels INAV's own parameters and switches the rest off", () => {
    expect(commandDef(20, "inav")?.params[0]?.key).toBe("landAtHome");
    expect(commandDef(21, "inav")?.params.map((p) => p?.key ?? null)).toEqual([null, null, "groundElev", null]);
    expect(commandDef(16, "inav")?.params.every((p) => p === null)).toBe(true);
  });

  it("sets INAV defaults when a command is picked", () => {
    const wp = newWaypoint(1, 59.9, 10.7, 30);
    // ArduPilot's CONDITION_YAW defaults direction 1, which INAV can't use.
    expect(withCommand(wp, 115, undefined, "ardupilot").param3).toBe(1);
    expect(withCommand(wp, 115, undefined, "inav").param3).toBe(0);
    expect(withCommand(wp, 178, undefined, "inav")).toMatchObject({ param1: 0, param2: 5, param3: 0 });
    expect(withCommand(wp, 20, undefined, "inav").param1).toBe(1);
  });

  it("has no terrain frame on INAV", () => {
    expect(framesFor("inav").map((f) => f.id)).toEqual([3, 0]);
    expect(framesFor("px4").map((f) => f.id)).toEqual([3, 0, 10]);
  });
});

describe("a camera row", () => {
  it("takes a photo when added: the shutter is parameter 5, in x", () => {
    expect(withCommand(newWaypoint(1, 59.9, 10.7, 30), 203)).toMatchObject({ frame: 2, x: 1, y: 0, z: 0 });
    expect(isNavWithPosition(withCommand(newWaypoint(1, 59.9, 10.7, 30), 203))).toBe(false);
    // Any other command without a place still loses the waypoint's.
    // Back to a waypoint: the shutter is no latitude.
    const shutter = withCommand(newWaypoint(1, 59.9, 10.7, 30), 203);
    expect(withCommand(shutter, 16, { lat: 59.8, lon: 10.6 })).toMatchObject({ x: 59.8, y: 10.6 });
    expect(withCommand(newWaypoint(1, 59.9, 10.7, 30), 183)).toMatchObject({ x: 0, y: 0 });
  });
});

describe("INAV new waypoints", () => {
  it("never get a terrain frame", async () => {
    const { defaultFrameFor } = await import("./missionCommands");
    expect(defaultFrameFor(10, "inav")).toBe(3);
    expect(defaultFrameFor(0, "inav")).toBe(0);
    expect(defaultFrameFor(10, "ardupilot")).toBe(10);
  });

  it("turn the planner's hold into HOLD_TIME and drop the acceptance radius", async () => {
    const { withPlannerDefaults } = await import("./planner");
    const wp = newWaypoint(1, 59.9, 10.7, 30);
    const prefs = { spline: true, holdS: 4.6, acceptRadius: 3, verifyHeight: false };
    expect(withPlannerDefaults(wp, prefs, "inav")).toMatchObject({ command: 19, param1: 5, param2: 0 });
    expect(withPlannerDefaults(wp, { ...prefs, holdS: 0 }, "inav")).toMatchObject({ command: 16, param1: 0, param2: 0 });
    expect(withPlannerDefaults(wp, prefs, "ardupilot").command).toBe(82);
  });
});

describe("the yaw field on PX4", () => {
  it("is empty for no yaw and says 0 for north", () => {
    const yaw = paramField(commandDef(16), 3, "px4");
    expect([0, null, 360, 90].map(yaw.show)).toEqual([null, null, 0, 90]);
    expect([0, 90].map(yaw.store)).toEqual([360, 90]);
    expect(yaw.empty).toBe(0);
  });

  it("leaves other fields and ArduPilot as they are", () => {
    for (const f of [paramField(commandDef(16), 3, "ardupilot"), paramField(commandDef(16), 0, "px4"), paramField(commandDef(31), 3, "px4")]) {
      expect([f.show(0), f.show(360), f.store(0), f.empty]).toEqual([0, 360, 0, undefined]);
    }
  });
});
