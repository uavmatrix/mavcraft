import { describe, expect, it } from "vitest";
import { actuatorSets, outputOf } from "./px4Outputs";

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
