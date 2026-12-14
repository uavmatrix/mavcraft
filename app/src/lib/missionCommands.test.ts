import { describe, expect, it } from "vitest";
import { commandDef, commandsFor, framesFor } from "./missionCommands";
import { newWaypoint, withCommand } from "./mission";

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
