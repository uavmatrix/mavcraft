import { describe, expect, it } from "vitest";
import { actuatorSets, outputOf, px4MotorCount, px4OutputList, px4TimerGroups, pwmPrefix } from "./px4Outputs";

describe("px4 outputs", () => {
  it("reads output names from any driver", () => {
    expect(outputOf("PWM_AUX_FUNC3")).toEqual({ group: "AUX", n: 3 });
    expect(outputOf("UAVCAN_SV_FUNC2")).toEqual({ group: "UAVCAN_SV", n: 2 });
    expect(outputOf("PWM_AUX_DIS3")).toBeNull();
  });
  it("lists offboard actuator sets and their outputs", () => {
    const p = { PWM_MAIN_FUNC1: { value: 101 }, PWM_AUX_FUNC2: { value: 302 }, PWM_AUX_FUNC1: { value: 301 }, PWM_MAIN_FUNC8: { value: 301 }, PWM_AUX_FUNC5: { value: 307 } };
    expect(actuatorSets(p)).toEqual([
      { index: 1, outputs: ["AUX 1", "MAIN 8"] },
      { index: 2, outputs: ["AUX 2"] },
    ]);
  });
});

describe("px4OutputList", () => {
  it("lists every output group, MAIN then AUX then the rest", () => {
    const v = (x: number) => ({ value: x });
    const list = px4OutputList({ PWM_AUX_FUNC2: v(0), UAVCAN_EC_FUNC1: v(101), PWM_MAIN_FUNC10: v(0), PWM_MAIN_FUNC2: v(102), PWM_AUX_FUNC1: v(201), BAT1_SOURCE: v(0) });
    expect(list.map((o) => `${o.group} ${o.n}`)).toEqual(["MAIN 2", "MAIN 10", "AUX 1", "AUX 2", "UAVCAN_EC 1"]);
    expect(list[2]!.param).toBe("PWM_AUX_FUNC1");
    expect(pwmPrefix("AUX")).toBe("PWM_AUX_");
    expect(pwmPrefix("UAVCAN_EC")).toBeNull();
  });
});

describe("px4TimerGroups", () => {
  it("lists only the timer groups the vehicle has, MAIN first", () => {
    const v = { value: 400 };
    expect(px4TimerGroups({ PWM_AUX_TIM1: v, PWM_MAIN_TIM0: v, PWM_AUX_TIM0: v, PWM_MAIN_FUNC1: { value: 101 } })).toEqual([
      { group: "MAIN", n: 0 },
      { group: "AUX", n: 0 },
      { group: "AUX", n: 1 },
    ]);
    // SITL: no PWM timers, so the ESC page shows no empty Protocol section.
    expect(px4TimerGroups({ SIM_GZ_EC_FUNC1: { value: 101 } })).toEqual([]);
  });
});

describe("px4MotorCount", () => {
  const v = (value: number) => ({ value });
  it("uses the rotor count of rotor mixers", () => {
    expect(px4MotorCount({ CA_AIRFRAME: v(0), CA_ROTOR_COUNT: v(6) })).toBe(6);
  });
  it("knows the rover mixers, which have no rotor count", () => {
    // PX4 SIH Ackermann rover: one drive motor and a steering servo.
    expect(px4MotorCount({ CA_AIRFRAME: v(5), CA_R_REV: v(1), PWM_MAIN_FUNC1: v(201), PWM_MAIN_FUNC2: v(101) })).toBe(1);
    expect(px4MotorCount({ CA_AIRFRAME: v(6) })).toBe(2);
    expect(px4MotorCount({ CA_AIRFRAME: v(13) })).toBe(4);
  });
  it("otherwise counts up to the highest motor an output drives", () => {
    expect(px4MotorCount({ CA_AIRFRAME: v(9), PWM_MAIN_FUNC1: v(101), PWM_AUX_FUNC3: v(103) })).toBe(3);
    expect(px4MotorCount({}, 4)).toBe(4);
  });
});
