import { describe, expect, it } from "vitest";
import { channelInUse, outputInUse, stickChannels } from "./inUse";

const p = (v: Record<string, number>) => Object.fromEntries(Object.entries(v).map(([k, value]) => [k, { value }]));

describe("outputInUse", () => {
  const params = p({ SERVO1_FUNCTION: 33, SERVO2_FUNCTION: 19, SERVO5_FUNCTION: 0, SERVO9_FUNCTION: 7 });
  it("names a motor and a control surface as what the vehicle flies with", () => {
    expect(outputInUse(params, 1, 27)).toMatchObject({ what: "Motor1", critical: true });
    expect(outputInUse(params, 2, 27)).toMatchObject({ what: "Elevator", critical: true });
  });
  it("lets a free output, or the one that already does the job, through", () => {
    expect(outputInUse(params, 5, 27)).toBeNull();
    expect(outputInUse(params, 9, 7)).toBeNull();
    expect(outputInUse(params, 9, 27)?.critical).toBe(false);
  });
});

describe("channelInUse", () => {
  const params = p({ RCMAP_ROLL: 1, RCMAP_PITCH: 2, RCMAP_THROTTLE: 3, RCMAP_YAW: 4, FLTMODE_CH: 5, MODE_CH: 8, RC1_OPTION: 0, RC6_OPTION: 0, RC7_OPTION: 153, RC9_OPTION: 22 });
  it("knows the sticks and the mode switch, however they are mapped", () => {
    expect(channelInUse(params, "copter", 1, 22)).toEqual({ role: "roll" });
    expect(channelInUse(params, "copter", 5, 22)).toEqual({ role: "mode" });
    expect(channelInUse(params, "rover", 8, 22)).toEqual({ role: "mode" });
    expect(channelInUse(params, "rover", 5, 22)).toBeNull();
    expect(stickChannels(p({ RCMAP_ROLL: 4, RCMAP_YAW: 1, RCMAP_PITCH: 2, RCMAP_THROTTLE: 3 }), "copter")).toEqual({ 1: "yaw", 2: "pitch", 3: "throttle", 4: "roll" });
  });
  it("keeps a stick a stick, also when the option is on it already", () => {
    expect(channelInUse(p({ RCMAP_ROLL: 1, RC1_OPTION: 22 }), "copter", 1, 22)).toEqual({ role: "roll" });
  });
  it("names another switch function, and lets a free channel through", () => {
    expect(channelInUse(params, "copter", 7, 22)?.what).toBeTruthy();
    expect(channelInUse(params, "copter", 6, 22)).toBeNull();
    expect(channelInUse(params, "copter", 9, 22)).toBeNull();
  });
});
