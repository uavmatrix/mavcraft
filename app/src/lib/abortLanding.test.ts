import { describe, expect, it } from "vitest";
import { canAbortLanding } from "./abortLanding";
import type { VehicleCommands } from "./core";
import { askFor } from "./safety";

const plane: VehicleCommands = {
  supported: true,
  rtl: "RTL",
  land: { type: "land_start" },
  hold: "LOITER",
  mission: "AUTO",
  takeoff: null,
  takeoff_mode: "TAKEOFF",
  aux_functions: true,
  follow: null,
  orbit: null,
  go_around: true,
  pause_in: [],
  change_alt: true,
  speed: "air",
  speed_modes: ["AUTO", "GUIDED", "AVOID_ADSB"],
};
const landing = { armed: true, mode: "AUTO", nav_command: 21 };

describe("abort landing", () => {
  it("shows on a plane flying a landing item in AUTO", () => {
    expect(canAbortLanding(plane, landing)).toBe(true);
    expect(canAbortLanding(plane, { ...landing, nav_command: 85 })).toBe(true);
    expect(canAbortLanding(plane, { ...landing, nav_command: 94 })).toBe(true);
  });

  it("hides anywhere the vehicle would refuse it", () => {
    // A waypoint, the loiter down to the approach, or an item not known yet.
    for (const nav_command of [16, 31, 189, 0]) expect(canAbortLanding(plane, { ...landing, nav_command })).toBe(false);
    for (const mode of ["RTL", "QLAND", "FBWA", "LOITER"]) expect(canAbortLanding(plane, { ...landing, mode })).toBe(false);
    expect(canAbortLanding(plane, { ...landing, armed: false })).toBe(false);
    expect(canAbortLanding({ ...plane, go_around: false }, landing)).toBe(false);
    expect(canAbortLanding({ ...plane, supported: false }, landing)).toBe(false);
    expect(canAbortLanding(null, landing)).toBe(false);
    expect(canAbortLanding(plane, null)).toBe(false);
  });

  it("never asks first: it only makes the landing safer", () => {
    expect(askFor({ kind: "goAround" }, true)).toBeNull();
  });
});
