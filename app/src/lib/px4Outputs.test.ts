import { describe, expect, it } from "vitest";
import { actuatorSets, outputOf, px4OutputList, pwmPrefix, escTimerGroups } from "./px4Outputs";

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

describe("escTimerGroups", () => {
  it("lists the timer groups the board has", () => {
    expect(escTimerGroups({ PWM_MAIN_TIM0: { value: 400 }, PWM_MAIN_TIM1: { value: -5 }, PWM_MAIN_TIM3: { value: 400 } })).toEqual([0, 1, 3]);
  });
  it("is empty on SIH, which has no PWM outputs", () => {
    expect(escTimerGroups({ SYS_AUTOSTART: { value: 10040 } })).toEqual([]);
  });
});
