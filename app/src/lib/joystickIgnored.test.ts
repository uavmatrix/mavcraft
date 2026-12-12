import { describe, expect, it } from "vitest";
import { sticksIgnored } from "./joystick";
import type { VehicleProfile } from "./core";

const prof = (cls: VehicleProfile["kind"]["class"], modes: string[], firmware: VehicleProfile["kind"]["firmware"] = "ardupilot", vtol: VehicleProfile["kind"]["vtol"] = "no") => ({
  kind: { firmware, class: cls, vtol },
  modes: modes.map((name, i) => ({ name, custom_mode: i })),
});

const PLANE = ["MANUAL", "FBWA", "CRUISE", "GUIDED", "RTL", "TAKEOFF", "AUTO", "QLOITER", "QHOVER", "QSTABILIZE", "QRTL"];

describe("sticksIgnored", () => {
  it("says a plane in GUIDED, RTL or TAKEOFF ignores the sticks and offers FBWA, CRUISE, MANUAL", () => {
    for (const m of ["GUIDED", "RTL", "TAKEOFF", "AUTO"]) {
      expect(sticksIgnored(prof("plane", PLANE), m)).toEqual({ mode: m, use: ["FBWA", "CRUISE", "MANUAL"] });
    }
  });

  it("is quiet in modes the sticks fly", () => {
    for (const m of ["MANUAL", "FBWA", "CRUISE"]) expect(sticksIgnored(prof("plane", PLANE), m)).toBeNull();
    expect(sticksIgnored(prof("copter", ["LOITER", "ALT_HOLD", "STABILIZE", "GUIDED"]), "LOITER")).toBeNull();
  });

  it("offers hover modes to a QuadPlane in a Q mode, and only modes the vehicle has", () => {
    expect(sticksIgnored(prof("plane", PLANE, "ardupilot", "yes"), "QRTL")?.use).toEqual(["QLOITER", "QHOVER", "QSTABILIZE"]);
    expect(sticksIgnored(prof("copter", ["STABILIZE", "GUIDED"]), "GUIDED")?.use).toEqual(["STABILIZE"]);
    expect(sticksIgnored(prof("boat", ["MANUAL", "HOLD"]), "HOLD")?.use).toEqual(["MANUAL"]);
  });

  it("says nothing for PX4 (sticks take over by themselves) or unknown vehicles", () => {
    expect(sticksIgnored(prof("copter", ["POSCTL", "MISSION"], "px4"), "MISSION")).toBeNull();
    expect(sticksIgnored(prof("other", ["AUTO"]), "AUTO")).toBeNull();
    expect(sticksIgnored(null, "GUIDED")).toBeNull();
  });
});
