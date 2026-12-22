import { describe, expect, it } from "vitest";
import { droneModel } from "./droneModel";
import { SETUP_PAGES, type SetupPage } from "./setupPages";
import { setupPageState, type PageState } from "./setupAvailability";
import { partOf, setupParts, stepsLeft } from "./setupParts";

const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));
const params = P({ FRAME_CLASS: 1, FRAME_TYPE: 1, COMPASS_OFS_X: 0, COMPASS_OFS_Y: 0, COMPASS_OFS_Z: 0, INS_ACCOFFS_X: 0.1, INS_ACCOFFS_Y: 0, INS_ACCOFFS_Z: 0, BATT_MONITOR: 0, MNT1_TYPE: 1, RNGFND1_TYPE: 0, SERVO1_FUNCTION: 33 });
const states = Object.fromEntries(SETUP_PAGES.map((p) => [p, setupPageState(p, { fw: "ardupilot", cls: "copter", params })])) as Record<SetupPage, PageState>;

describe("setupParts", () => {
  const parts = setupParts(droneModel({ firmware: "ardupilot", class: "copter", mav_type: 2 }, params)!, states, { compass: false, accel: true });
  const by = Object.fromEntries(parts.map((p) => [p.anchor, p]));
  it("says how each part stands", () => {
    expect(by.gps).toMatchObject({ page: "compass", state: "todo" });
    expect(by.autopilot.state).toBe("done");
    expect(by.battery.state).toBe("off");
    expect(by.motors.state).toBe("plain");
  });
  it("names only the extras that are fitted, and no control surfaces on a copter", () => {
    expect(by.gimbal).toBeTruthy();
    expect(by.rangefinder).toBeUndefined();
    expect(by.servos).toBeUndefined();
  });
  it("opens PX4's one page of outputs from the wing and tail", () => {
    const px = P({ CA_AIRFRAME: 1 });
    const st = Object.fromEntries(SETUP_PAGES.map((p) => [p, setupPageState(p, { fw: "px4", cls: "plane", params: px })])) as Record<SetupPage, PageState>;
    const servos = setupParts(droneModel({ firmware: "px4", class: "plane", mav_type: 1 }, px)!, st, {}).find((p) => p.anchor === "servos");
    expect(servos).toMatchObject({ page: "motors", state: "plain" });
  });
  it("finds the part a page is about", () => {
    expect(partOf(parts, "compass")).toBe("gps");
    expect(partOf(parts, "esc")).toBe("motors");
    expect(partOf(parts, "failsafe")).toBeNull();
  });
});

it("lists what the vehicle itself shows is missing, not what it can't tell", () => {
  expect(stepsLeft(["frame", "accel", "compass", "modes", "battery", "failsafe"], "ardupilot", params)).toEqual(["compass", "battery"]);
});
