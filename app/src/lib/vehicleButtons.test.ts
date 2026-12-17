import { describe, expect, it } from "vitest";
import type { VehicleCommands, VehicleProfile } from "./core";
import { flightButtons } from "./vehicleButtons";

const cmds = (o: Partial<VehicleCommands>): VehicleCommands =>
  ({ supported: true, rtl: "RTL", land: { type: "mode", mode: "LAND" }, hold: "LOITER", mission: "AUTO", takeoff: "guided_nav_takeoff", takeoff_mode: null, aux_functions: true, follow: null, orbit: null, pause_in: [], change_alt: true, speed: "ground", speed_modes: [], go_around: false, ...o }) as VehicleCommands;
const profile = (cls: VehicleProfile["kind"]["class"], o: Partial<VehicleCommands>, vtol: VehicleProfile["kind"]["vtol"] = "no"): VehicleProfile => ({ kind: { firmware: "ardupilot", class: cls, vtol }, modes: [], commands: cmds(o) });

describe("flightButtons", () => {
  it("keeps takeoff and Land on a copter and a plane", () => {
    expect(flightButtons(profile("copter", {}))).toEqual({ takeoff: true, rtlMode: null, land: true, landMode: null });
    expect(flightButtons(profile("plane", { land: { type: "land_start" }, takeoff: "plane_takeoff_mode" }))).toEqual({ takeoff: true, rtlMode: null, land: true, landMode: null });
    expect(flightButtons(profile("plane", { land: { type: "mode", mode: "QLAND" } }, "yes")).landMode).toBeNull();
  });

  it("drops takeoff on a rover or boat and names Land by what it does (Hold)", () => {
    for (const cls of ["rover", "boat"] as const) {
      expect(flightButtons(profile(cls, { takeoff: null, land: { type: "mode", mode: "HOLD" }, hold: "HOLD" }))).toEqual({ takeoff: false, rtlMode: null, land: true, landMode: "HOLD" });
    }
  });

  it("shows one Surface button on a sub, where Return and Land both surface", () => {
    expect(flightButtons(profile("sub", { takeoff: null, rtl: "SURFACE", land: { type: "mode", mode: "SURFACE" } }))).toEqual({ takeoff: false, rtlMode: "SURFACE", land: false, landMode: "SURFACE" });
  });

  it("leaves every button in place (disabled) until the vehicle is known", () => {
    const all = { takeoff: true, rtlMode: null, land: true, landMode: null };
    expect(flightButtons(null)).toEqual(all);
    expect(flightButtons(profile("plane", { takeoff: null, land: null }, "unknown"))).toEqual(all);
    expect(flightButtons(profile("other", { supported: false, takeoff: null, rtl: null, land: null }))).toEqual(all);
  });
});
