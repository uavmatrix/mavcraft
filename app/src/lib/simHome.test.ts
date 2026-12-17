import { describe, expect, it } from "vitest";
import { DEFAULT_SIM_HOME, autoHomeKeys, chooseSimHome, wrapLon } from "./simHome";

const none = { lat: 0, lon: 0, from: "" };
const DRONE = { lat: 60.1, lon: 11.1 };
const LAST = { lat: 58.9, lon: 5.7 };

describe("chooseSimHome", () => {
  it("keeps a spot the user picked over everything", () => {
    expect(chooseSimHome({ saved: { lat: 1, lon: 2, from: "picked" }, droneHome: DRONE, lastDroneHome: LAST })).toEqual({ lat: 1, lon: 2, from: "picked" });
    expect(chooseSimHome({ saved: { lat: 3, lon: 4, from: "plan" }, droneHome: DRONE }).from).toBe("plan");
  });

  it("uses the connected drone's home, then the last drone's home", () => {
    expect(chooseSimHome({ saved: none, droneHome: DRONE, lastDroneHome: LAST })).toEqual({ ...DRONE, from: "drone" });
    expect(chooseSimHome({ saved: none, droneHome: null, lastDroneHome: LAST })).toEqual({ ...LAST, from: "lastDrone" });
  });

  it("ignores a home saved by older versions (no source)", () => {
    expect(chooseSimHome({ saved: { lat: 61, lon: 12, from: "" }, lastDroneHome: LAST }).from).toBe("lastDrone");
  });

  it("falls back to a fixed town", () => {
    expect(chooseSimHome({ saved: none })).toEqual({ ...DEFAULT_SIM_HOME, from: "town" });
    expect(chooseSimHome({ saved: none, droneHome: { lat: 0, lon: 0 }, lastDroneHome: { lat: 95, lon: 0 } }).from).toBe("town");
  });
});

describe("wrapLon", () => {
  it("wraps longitudes picked past ±180°", () => {
    expect(wrapLon(181)).toBeCloseTo(-179);
    expect(wrapLon(-181)).toBeCloseTo(179);
    expect(wrapLon(540)).toBeCloseTo(-180);
    expect(wrapLon(10.75)).toBeCloseTo(10.75);
  });
});

describe("autoHomeKeys", () => {
  it("offers the drone's home only when there is one", () => {
    expect(autoHomeKeys({ droneHome: { lat: 60, lon: 10 } }).label).toBe("homeAuto");
    expect(autoHomeKeys({ droneHome: null, lastDroneHome: { lat: 60, lon: 10 } }).label).toBe("homeAutoLast");
    // No drone now or before: back to the default spot, said as such.
    expect(autoHomeKeys({ droneHome: null, lastDroneHome: { lat: 0, lon: 0 } })).toEqual({ label: "homeAutoTown", hint: "homeAutoTownHint" });
  });
});
