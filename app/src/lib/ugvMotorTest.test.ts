import { describe, expect, it } from "vitest";
import { ugvMotorOutputs } from "./ugvMotorTest";

const p = (fns: Record<number, number>) => Object.fromEntries(Object.entries(fns).map(([n, v]) => [`SERVO${n}_FUNCTION`, { value: v }]));

describe("ugvMotorOutputs", () => {
  it("skid steering: throttle left and right only", () => {
    expect(ugvMotorOutputs(p({ 1: 73, 2: 0, 3: 74, 4: 0 }))).toEqual([
      { test: 3, name: "throttleLeft", servos: [1] },
      { test: 4, name: "throttleRight", servos: [3] },
    ]);
  });

  it("Ackermann: throttle and steering", () => {
    expect(ugvMotorOutputs(p({ 1: 26, 3: 70 }))).toEqual([
      { test: 1, name: "throttle", servos: [3] },
      { test: 2, name: "steering", servos: [1] },
    ]);
  });

  it("omni: Motor 1-4", () => {
    expect(ugvMotorOutputs(p({ 1: 33, 2: 34, 3: 35, 4: 36 })).map((o) => [o.test, o.name])).toEqual([
      [1, "motor"],
      [2, "motor"],
      [3, "motor"],
      [4, "motor"],
    ]);
  });

  it("an output on two servos lists both; no mainsail; nothing without functions", () => {
    expect(ugvMotorOutputs(p({ 1: 73, 2: 73, 3: 74, 4: 74, 5: 89 }))).toEqual([
      { test: 3, name: "throttleLeft", servos: [1, 2] },
      { test: 4, name: "throttleRight", servos: [3, 4] },
    ]);
    expect(ugvMotorOutputs({})).toEqual([]);
  });
});
