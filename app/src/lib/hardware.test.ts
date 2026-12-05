import { describe, expect, it } from "vitest";
import {
  barPct,
  battPrefix,
  channelWith,
  compassMotOutcome,
  fitFlow,
  flowScaler,
  hardwarePageApplies,
  interferenceGrade,
  moveAssignment,
  rescale,
  servoChannels,
  servoRangeError,
} from "./hardware";

const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));

describe("which hardware pages a vehicle gets", () => {
  const ap = P({
    BATT_MONITOR: 4,
    SERVO1_FUNCTION: 33,
    ARSPD_TYPE: 0,
    RNGFND1_TYPE: 0,
    FLOW_TYPE: 0,
    MNT1_TYPE: 0,
    COMPASS_MOTCT: 0,
  });
  it("ArduCopter: everything but airspeed until a sensor is set", () => {
    expect(hardwarePageApplies("battery", "ardupilot", "copter", ap)).toBe(true);
    expect(hardwarePageApplies("servos", "ardupilot", "copter", ap)).toBe(true);
    expect(hardwarePageApplies("airspeed", "ardupilot", "copter", ap)).toBe(false);
    expect(
      hardwarePageApplies("airspeed", "ardupilot", "copter", {
        ...ap,
        ...P({ ARSPD_TYPE: 1 }),
      }),
    ).toBe(true);
    expect(hardwarePageApplies("compassmot", "ardupilot", "copter", ap)).toBe(true);
  });
  it("compassmot is ArduCopter only", () => {
    expect(hardwarePageApplies("compassmot", "ardupilot", "plane", ap)).toBe(false);
    expect(hardwarePageApplies("compassmot", "ardupilot", "rover", ap)).toBe(false);
    expect(hardwarePageApplies("compassmot", "px4", "copter", ap)).toBe(false);
  });
  it("serial ports: ArduPilot with SERIALn parameters, never PX4", () => {
    expect(hardwarePageApplies("serial", "ardupilot", "copter", P({ SERIAL0_PROTOCOL: 2 }))).toBe(true);
    expect(hardwarePageApplies("serial", "ardupilot", "copter", ap)).toBe(false);
    expect(hardwarePageApplies("serial", "px4", "copter", P({ SERIAL0_PROTOCOL: 2 }))).toBe(false);
  });
  it("planes always get airspeed", () => {
    expect(hardwarePageApplies("airspeed", "ardupilot", "plane", ap)).toBe(true);
  });
  it("a missing driver hides its page", () => {
    expect(hardwarePageApplies("flow", "ardupilot", "plane", P({ BATT_MONITOR: 4 }))).toBe(false);
  });
  it("PX4 has no servo page (Actuators) and unknown firmware gets nothing", () => {
    const px = P({
      BAT1_SOURCE: 0,
      EKF2_RNG_CTRL: 1,
      EKF2_OF_CTRL: 0,
      MNT_MODE_IN: -1,
    });
    expect(hardwarePageApplies("servos", "px4", "copter", px)).toBe(false);
    expect(hardwarePageApplies("battery", "px4", "copter", px)).toBe(true);
    expect(hardwarePageApplies("gimbal", "px4", "copter", px)).toBe(true);
    expect(hardwarePageApplies("battery", "generic", "copter", ap)).toBe(false);
  });
});

describe("battery calibration", () => {
  it("scales by measured / reported", () => {
    expect(rescale(10.1, 12.0, 12.6, 1)).toEqual({ ok: true, value: 10.605 });
    expect(rescale(17, 10, 9, 0.5)).toEqual({ ok: true, value: 15.3 });
  });
  it("refuses a missing reading, bad input and wild changes", () => {
    expect(rescale(10, 0.2, 12, 1)).toEqual({ ok: false, why: "noReading" });
    expect(rescale(10, 12, 0, 1)).toEqual({ ok: false, why: "badInput" });
    expect(rescale(undefined, 12, 12, 1)).toEqual({
      ok: false,
      why: "badInput",
    });
    expect(rescale(10, 5, 12.6, 1)).toEqual({ ok: false, why: "tooFar" });
  });
  it("names monitors like ArduPilot", () => {
    expect(battPrefix(1)).toBe("BATT");
    expect(battPrefix(2)).toBe("BATT2");
  });
});

describe("servo outputs", () => {
  it("lists the channels the vehicle has", () => {
    expect(servoChannels(P({ SERVO1_FUNCTION: 33, SERVO2_FUNCTION: 34, SERVO16_FUNCTION: 0 }))).toEqual([1, 2, 16]);
  });
  it("checks min < max with trim between", () => {
    expect(servoRangeError(1100, 1500, 1900)).toBeNull();
    expect(servoRangeError(1900, 1500, 1100)).toBe("order");
    expect(servoRangeError(1100, 2000, 1900)).toBe("order");
    expect(servoRangeError(100, 1500, 1900)).toBe("range");
  });
  it("draws bars inside 0..100", () => {
    expect(barPct(1500)).toBe(50);
    expect(barPct(3000)).toBe(100);
    expect(barPct(NaN)).toBe(0);
  });
});

describe("gimbal assignments", () => {
  const p = P({
    SERVO1_FUNCTION: 33,
    SERVO9_FUNCTION: 7,
    SERVO10_FUNCTION: 0,
    RC6_OPTION: 213,
    RC7_OPTION: 0,
  });
  it("finds the channel holding a function", () => {
    expect(channelWith(p, "SERVO", "_FUNCTION", 7)).toBe(9);
    expect(channelWith(p, "RC", "_OPTION", 213, 16)).toBe(6);
    expect(channelWith(p, "SERVO", "_FUNCTION", 6)).toBe(0);
  });
  it("moves a function: clears the old channel, sets the new", () => {
    expect(moveAssignment(p, "SERVO", "_FUNCTION", 7, 10)).toEqual([
      ["SERVO9_FUNCTION", 0],
      ["SERVO10_FUNCTION", 7],
    ]);
    expect(moveAssignment(p, "SERVO", "_FUNCTION", 7, 0)).toEqual([["SERVO9_FUNCTION", 0]]);
    expect(moveAssignment(p, "SERVO", "_FUNCTION", 7, 9)).toEqual([]);
    // A channel the vehicle doesn't have is never written.
    expect(moveAssignment(p, "SERVO", "_FUNCTION", 7, 20)).toEqual([["SERVO9_FUNCTION", 0]]);
  });
});

describe("optical flow scale", () => {
  const rock = (k: number, n = 40) =>
    Array.from({ length: n }, (_, i) => {
      const body = Math.sin(i / 3) * 1.5;
      return { flow: body * k, body };
    });
  it("measures flow ÷ body rate while rotating", () => {
    const f = fitFlow(rock(1.2))!;
    expect(f.ratio).toBeCloseTo(1.2, 5);
    expect(f.r).toBeCloseTo(1, 5);
  });
  it("ignores still moments and waits for enough samples", () => {
    expect(fitFlow(rock(1, 5))).toBeNull();
    expect(fitFlow(Array.from({ length: 50 }, () => ({ flow: 0.01, body: 0.05 })))).toBeNull();
  });
  it("turns the ratio into FLOW_FxSCALER", () => {
    // Flow reads 20 % high with scaler 0: the factor drops to 1/1.2.
    expect(flowScaler(0, 1.2)).toBe(-167);
    expect(flowScaler(100, 1)).toBe(100);
    expect(flowScaler(0, 0.5)).toBe(null); // +1000, out of range
    expect(flowScaler(0, -1)).toBe(null); // wrong orientation, not scale
  });
});

describe("compassmot", () => {
  it("grades interference like ArduPilot's guidance", () => {
    expect(interferenceGrade(12)).toBe("good");
    expect(interferenceGrade(45)).toBe("ok");
    expect(interferenceGrade(75)).toBe("poor");
  });
  it("reads the outcome from the final status text", () => {
    expect(compassMotOutcome("Calibration successful")).toBe("ok");
    expect(compassMotOutcome("Failed")).toBe("failed");
    expect(compassMotOutcome("Starting calibration")).toBeNull();
  });
});
