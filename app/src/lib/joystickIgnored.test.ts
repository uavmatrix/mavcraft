import { describe, expect, it } from "vitest";
import { joyOutput, sticksIgnored, takesSticksFrom } from "./joystick";
import type { VehicleProfile } from "./core";

const prof = (cls: VehicleProfile["kind"]["class"], modes: string[], firmware: VehicleProfile["kind"]["firmware"] = "ardupilot", vtol: VehicleProfile["kind"]["vtol"] = "no") => ({
  kind: { firmware, class: cls, vtol },
  modes: modes.map((name, i) => ({ name, custom_mode: i })),
});

const PLANE = ["MANUAL", "FBWA", "CRUISE", "GUIDED", "RTL", "TAKEOFF", "AUTO", "QLOITER", "QHOVER", "QSTABILIZE", "QRTL"];

describe("sticksIgnored", () => {
  it("says a plane in GUIDED, RTL or TAKEOFF ignores the sticks and offers FBWA, CRUISE, MANUAL", () => {
    for (const m of ["GUIDED", "RTL", "TAKEOFF", "AUTO"]) {
      expect(sticksIgnored(prof("plane", PLANE), m, 0)).toEqual({ mode: m, use: ["FBWA", "CRUISE", "MANUAL"], nudge: false });
    }
  });

  it("says the sticks only nudge a plane in an auto mode with stick mixing on (its default)", () => {
    expect(sticksIgnored(prof("plane", PLANE), "GUIDED")?.nudge).toBe(true);
    expect(sticksIgnored(prof("plane", PLANE), "AUTO", 1)?.nudge).toBe(true);
    expect(sticksIgnored(prof("plane", PLANE), "AUTO", 3)?.nudge).toBe(false);
    expect(sticksIgnored(prof("copter", ["LOITER", "GUIDED"]), "GUIDED", 1)?.nudge).toBe(false);
  });

  it("is quiet in modes the sticks fly", () => {
    for (const m of ["MANUAL", "FBWA", "CRUISE"]) expect(sticksIgnored(prof("plane", PLANE), m)).toBeNull();
    expect(sticksIgnored(prof("copter", ["LOITER", "ALT_HOLD", "STABILIZE", "GUIDED"]), "LOITER")).toBeNull();
  });

  it("offers hover modes to a QuadPlane in a Q mode, and only modes the vehicle has", () => {
    expect(sticksIgnored(prof("plane", PLANE, "ardupilot", "yes"), "QRTL")?.use).toEqual(["QLOITER", "QHOVER", "QSTABILIZE"]);
    // Known from the mode name, before Q_ENABLE has loaded.
    expect(sticksIgnored(prof("plane", PLANE, "ardupilot", "unknown"), "QRTL")).toMatchObject({ use: ["QLOITER", "QHOVER", "QSTABILIZE"], nudge: false });
    expect(sticksIgnored(prof("plane", [...PLANE, "LOITER_ALT_QLAND"], "ardupilot", "unknown"), "LOITER_ALT_QLAND")?.use).toEqual(["QLOITER", "QHOVER", "QSTABILIZE"]);
    expect(sticksIgnored(prof("copter", ["STABILIZE", "GUIDED"]), "GUIDED")?.use).toEqual(["STABILIZE"]);
    expect(sticksIgnored(prof("boat", ["MANUAL", "HOLD"]), "HOLD")?.use).toEqual(["MANUAL"]);
  });

  it("leaves ArduSub's SURFACE alone (it still steers)", () => {
    expect(sticksIgnored(prof("sub", ["MANUAL", "SURFACE"]), "SURFACE")).toBeNull();
  });

  it("says nothing for PX4 (sticks take over by themselves) or unknown vehicles", () => {
    expect(sticksIgnored(prof("copter", ["POSCTL", "MISSION"], "px4"), "MISSION")).toBeNull();
    expect(sticksIgnored(prof("other", ["AUTO"]), "AUTO")).toBeNull();
    expect(sticksIgnored(null, "GUIDED")).toBeNull();
  });
});

describe("takesSticksFrom", () => {
  it("compares the vehicle's setting with the system ID the app uses", () => {
    expect(takesSticksFrom(255, 255)).toBe(true);
    expect(takesSticksFrom(245, 245)).toBe(true);
    expect(takesSticksFrom(245, 255)).toBe(false);
    // ArduPilot 4.7: a range.
    expect(takesSticksFrom(245, 240, 250)).toBe(true);
    expect(takesSticksFrom(255, 240, 250)).toBe(false);
  });
});

it("says how Auto sends the sticks, as the core does", () => {
  expect(joyOutput("auto", "px4", "copter")).toBe("manual_control");
  expect(joyOutput("auto", "ardupilot", "sub")).toBe("manual_control");
  expect(joyOutput("auto", "ardupilot", "copter")).toBe("rc_override");
  expect(joyOutput("rc_override", "ardupilot", "sub")).toBe("rc_override");
});
