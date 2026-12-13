import { describe, expect, it } from "vitest";
import { ARM_WINDOW_MS, homesResetOnArm, newHomeWatch, rememberHome } from "./homeWatch";

const HOME = { lat: 59.9, lon: 10.7 };
const ARMED_AT = { lat: 59.9009, lon: 10.7 }; // ~100 m north
const v = (armed: boolean, at = HOME) => ({ sysid: 1, armed, has_home: true, home_lat: at.lat, home_lon: at.lon });

describe("homesResetOnArm", () => {
  it("warns when arming moves the home that was set", () => {
    const w = newHomeWatch();
    rememberHome(w, 1, HOME.lat, HOME.lon);
    expect(homesResetOnArm(w, [v(false)], 0)).toEqual([]);
    expect(homesResetOnArm(w, [v(true)], 1000)).toEqual([]);
    expect(homesResetOnArm(w, [v(true, ARMED_AT)], 1500)).toEqual([1]);
    // Once.
    expect(homesResetOnArm(w, [v(true, ARMED_AT)], 1600)).toEqual([]);
  });

  it("stays quiet when the vehicle keeps it (ArduPilot and PX4 lock a home set by command)", () => {
    const w = newHomeWatch();
    rememberHome(w, 1, HOME.lat, HOME.lon);
    homesResetOnArm(w, [v(false)], 0);
    expect(homesResetOnArm(w, [v(true)], 1000)).toEqual([]);
    expect(homesResetOnArm(w, [v(true)], 5000)).toEqual([]);
  });

  it("waits for the vehicle to report the new home first", () => {
    const w = newHomeWatch();
    homesResetOnArm(w, [v(false, ARMED_AT)], 0);
    rememberHome(w, 1, HOME.lat, HOME.lon);
    // Still the old home: not reported yet, not a reset.
    expect(homesResetOnArm(w, [v(true, ARMED_AT)], 100)).toEqual([]);
  });

  it("forgets it when home moves another way (another ground station, long after arming)", () => {
    const w = newHomeWatch();
    rememberHome(w, 1, HOME.lat, HOME.lon);
    homesResetOnArm(w, [v(false)], 0);
    homesResetOnArm(w, [v(true)], 1000);
    expect(homesResetOnArm(w, [v(true, ARMED_AT)], 1000 + ARM_WINDOW_MS + 1)).toEqual([]);
    expect(w.wanted.has(1)).toBe(false);
  });
});
