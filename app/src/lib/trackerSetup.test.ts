import { describe, expect, it } from "vitest";
import { changedLimits, limitsProblem, moveOutput, outputOf, outputsOf, pwmLimits, testPwm, testRange, TRACKER_PARAMS, waitingLabel, writeInTurn } from "./trackerSetup";

const p = { SERVO1_FUNCTION: 71, SERVO2_FUNCTION: 72, SERVO3_FUNCTION: 0, SERVO1_MIN: 1100, SERVO1_MAX: 1900, SERVO1_TRIM: 1500, SERVO1_REVERSED: 1 };

describe("tracker setup", () => {
  it("finds the pan and tilt outputs", () => {
    expect(outputOf(p, "yaw")).toBe(1);
    expect(outputOf(p, "pitch")).toBe(2);
    expect(outputOf({ SERVO1_FUNCTION: 0 }, "yaw")).toBeNull();
    expect(outputsOf(p)).toEqual([1, 2, 3]);
  });

  it("moves an axis to another output and frees the old one", () => {
    expect(moveOutput(p, "yaw", 3)).toEqual([
      { name: "SERVO3_FUNCTION", value: 71 },
      { name: "SERVO1_FUNCTION", value: 0 },
    ]);
    expect(moveOutput(p, "yaw", 1)).toEqual([]);
    expect(moveOutput({ SERVO1_FUNCTION: 0 }, "pitch", 1)).toEqual([{ name: "SERVO1_FUNCTION", value: 72 }]);
  });

  it("reads limits with sane defaults", () => {
    expect(pwmLimits(p, 1)).toEqual({ min: 1100, max: 1900, trim: 1500, reversed: true, known: true });
    expect(pwmLimits(p, null)).toEqual({ min: 1000, max: 2000, trim: 1500, reversed: false, known: false });
    expect(pwmLimits(p, 2).known).toBe(false);
  });

  it("keeps a test move inside the output's limits", () => {
    expect(testPwm(2500, { min: 1100, max: 1900 })).toBe(1900);
    expect(testPwm(900, { min: 1100, max: 1900 })).toBe(1100);
    expect(testPwm(1600.4, { min: 1100, max: 1900 })).toBe(1600);
    expect(testPwm(3000, { min: 500, max: 2500 })).toBe(2200);
    // Limits outside what the core sends: no test at all.
    expect(testPwm(600, { min: 500, max: 700 })).toBeNull();
    expect(testPwm(2400, { min: 2300, max: 2500 })).toBeNull();
    expect(testRange({ min: 2300, max: 2500 })).toBeNull();
  });

  it("names the settings that wait for a restart", () => {
    expect(["YAW_RANGE", "PITCH_MIN", "PITCH_MAX", "SERVO3_FUNCTION"].map(waitingLabel)).toEqual([
      "tracker.setup.yawRange",
      "tracker.setup.pitchMin",
      "tracker.setup.pitchMax",
      "tracker.setup.output",
    ]);
  });

  it("writes only the limits that changed", () => {
    const was = { min: 1100, max: 1900, trim: 1500 };
    expect(changedLimits(3, was, { min: 1000, max: 2000, trim: 1500 })).toEqual([
      { name: "SERVO3_MIN", value: 1000 },
      { name: "SERVO3_MAX", value: 2000 },
    ]);
    expect(changedLimits(3, was, was)).toEqual([]);
  });

  it("stops at the first value the tracker doesn't take, and names it", async () => {
    const values = [1, 2, 3].map((value) => ({ name: `P${value}`, value }));
    const sent: string[] = [];
    const write = async (name: string) => {
      sent.push(name);
      if (name === "P2") throw new Error("timed out");
    };
    expect(await writeInTurn(values, write)).toEqual({ name: "P2", error: new Error("timed out") });
    expect(sent).toEqual(["P1", "P2"]);
    expect(await writeInTurn(values.slice(0, 1), write)).toBeNull();
  });

  it("checks PWM limits before saving", () => {
    expect(limitsProblem(1000, 2000, 1500)).toBeNull();
    expect(limitsProblem(2000, 1000, 1500)).toBe("order");
    expect(limitsProblem(1000, 2000, 2100)).toBe("trim");
    expect(limitsProblem(100, 2000, 1500)).toBe("range");
  });

  it("asks for each output's function", () => {
    expect(TRACKER_PARAMS).toContain("SERVO16_FUNCTION");
    expect(new Set(TRACKER_PARAMS).size).toBe(TRACKER_PARAMS.length);
  });
});
