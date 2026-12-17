import { describe, expect, it } from "vitest";
import type { VehicleCommands } from "./core";
import { landAsMode, noTakeoff } from "./landButton";

const c = (o: Partial<VehicleCommands>) => ({ supported: true, takeoff: null, land: null, ...o }) as VehicleCommands;

describe("Land and Takeoff controls per vehicle", () => {
  it("names the mode a rover or sub switches to, keeps Land for a landing", () => {
    expect(landAsMode(c({ land: { type: "mode", mode: "HOLD" } }))).toBe("HOLD");
    expect(landAsMode(c({ land: { type: "mode", mode: "SURFACE" } }))).toBe("SURFACE");
    expect(landAsMode(c({ land: { type: "mode", mode: "LAND" } }))).toBeNull();
    expect(landAsMode(c({ land: { type: "mode", mode: "QLAND" } }))).toBeNull();
    expect(landAsMode(c({ land: { type: "land_start" } }))).toBeNull();
    expect(landAsMode(null)).toBeNull();
  });
  it("leaves takeoff out only on a known vehicle without one", () => {
    expect(noTakeoff(c({ takeoff: null }))).toBe(true);
    expect(noTakeoff(c({ takeoff: "guided_nav_takeoff" }))).toBe(false);
    expect(noTakeoff(c({ supported: false }))).toBe(false);
    expect(noTakeoff(undefined)).toBe(false);
    // A plane before Q_ENABLE loads: its Takeoff finds out.
    expect(noTakeoff(c({ takeoff: null }), "unknown")).toBe(false);
    expect(noTakeoff(c({ takeoff: null }), "no")).toBe(true);
  });
});
