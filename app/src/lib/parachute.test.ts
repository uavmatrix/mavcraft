import { describe, expect, it } from "vitest";
import { artState, blocking, canRelease, outputReleased, problems, px4ChuteOutputs, releaseOutput } from "./parachute";
import { hardwarePageApplies } from "./hardware";

const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));

const servo = P({ CHUTE_ENABLED: 1, CHUTE_TYPE: 10, CHUTE_SERVO_ON: 1900, CHUTE_SERVO_OFF: 1100, CHUTE_ALT_MIN: 10, SERVO8_FUNCTION: 0, SERVO9_FUNCTION: 27 });

describe("parachute setup", () => {
  it("finds the release output: servo, relay by function (4.5+), relay by CHUTE_TYPE (older)", () => {
    expect(releaseOutput(servo)).toEqual({ kind: "servo", n: 9 });
    expect(releaseOutput(P({ CHUTE_TYPE: 0, RELAY1_FUNCTION: 1, RELAY2_FUNCTION: 3 }))).toEqual({ kind: "relay", n: 2 });
    expect(releaseOutput(P({ CHUTE_TYPE: 2 }))).toEqual({ kind: "relay", n: 3 });
    expect(releaseOutput(P({ CHUTE_TYPE: 10, SERVO9_FUNCTION: 0 }))).toEqual({ kind: "servo", n: 0 });
  });

  it("says what stops it, and which problems only warn", () => {
    expect(problems(servo)).toEqual([]);
    expect(problems({ ...servo, ...P({ CHUTE_ENABLED: 0, SERVO9_FUNCTION: 0 }) })).toEqual(["off", "noOutput"]);
    const warn = problems({ ...servo, ...P({ CHUTE_SERVO_ON: 1100, CHUTE_ALT_MIN: 0 }) });
    expect(warn).toEqual(["samePwm", "noAltMin"]);
    expect(blocking(warn)).toEqual([]);
    expect(problems(P({ CHUTE_ENABLED: 1, CHUTE_TYPE: 0, RELAY1_FUNCTION: 3, RELAY1_PIN: -1 }))).toEqual(["noPin"]);
  });

  it("draws packed, off, testing and released", () => {
    expect(artState(servo, null, false)).toBe("packed");
    expect(artState({ ...servo, ...P({ CHUTE_ENABLED: 0 }) }, null, false)).toBe("off");
    expect(artState(servo, null, true)).toBe("testing");
    expect(artState(servo, { chute: { released: true, released_ms: 0, released_age_ms: 0, refused: null, refused_ms: 0 } }, false)).toBe("released");
  });

  it("reads the live output position", () => {
    const sv = Array(16).fill(0);
    sv[8] = 1890;
    expect(outputReleased(servo, { servo: sv, relay_on: 0 })).toBe(true);
    sv[8] = 1105;
    expect(outputReleased(servo, { servo: sv, relay_on: 0 })).toBe(false);
    expect(outputReleased(P({ CHUTE_TYPE: 0, RELAY1_FUNCTION: 0, RELAY2_FUNCTION: 3 }), { servo: sv, relay_on: 0b10 })).toBe(true);
  });

  it("offers the Fly view release only for a ready ArduPilot parachute", () => {
    expect(canRelease("ardupilot", servo)).toBe(true);
    expect(canRelease("px4", servo)).toBe(false);
    expect(canRelease("ardupilot", { ...servo, ...P({ CHUTE_ENABLED: 0 }) })).toBe(false);
    expect(canRelease("ardupilot", { ...servo, ...P({ SERVO9_FUNCTION: 0 }) })).toBe(false);
  });

  it("lists PX4 parachute outputs and shows the page where the firmware has it", () => {
    expect(px4ChuteOutputs(P({ PWM_MAIN_FUNC1: 101, PWM_AUX_FUNC6: 401 }))).toEqual(["PWM_AUX_FUNC6"]);
    expect(hardwarePageApplies("parachute", "ardupilot", "copter", P({ CHUTE_ENABLED: 0 }))).toBe(true);
    expect(hardwarePageApplies("parachute", "ardupilot", "rover", P({}))).toBe(false);
    expect(hardwarePageApplies("parachute", "px4", "copter", P({ COM_PARACHUTE: 0 }))).toBe(true);
  });
});
