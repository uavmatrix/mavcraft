import { describe, expect, it } from "vitest";
import { armsAndTakesOffInOneStep, interlock, bladePitch, collectivePwm, heliFrame, heliIssues, heliPageApplies, heliStatus, isHeli, pilotModes, swashServos, tailFunctions, throttleCurve } from "./heli";
import { ardupilotStatus } from "./setupStatus";

const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));

// A single-rotor heli as ArduCopter heli SITL starts (copter-heli.parm), set up.
const SINGLE = {
  FRAME_CLASS: 6,
  H_RSC_MODE: 2,
  H_RSC_SETPOINT: 66,
  H_RSC_RAMP_TIME: 1,
  H_RSC_RUNUP_TIME: 10,
  H_RSC_IDLE: 0,
  H_RSC_CRITICAL: 50,
  H_RSC_THRCRV_0: 25,
  H_RSC_THRCRV_25: 32,
  H_RSC_THRCRV_50: 38,
  H_RSC_THRCRV_75: 50,
  H_RSC_THRCRV_100: 100,
  H_SW_TYPE: 3,
  H_SW_COL_DIR: 0,
  H_SW_H3_PHANG: 0,
  H_COL_MIN: 1460,
  H_COL_MAX: 1740,
  H_COL_ANG_MIN: -2,
  H_COL_ANG_MAX: 12,
  H_COL_ZERO_THRST: 0,
  H_COL_LAND_MIN: -2,
  H_SV_MAN: 0,
  H_TAIL_TYPE: 0,
  H_GYR_GAIN: 350,
  H_GYR_GAIN_ACRO: 0,
  H_TAIL_SPEED: 50,
  SERVO1_FUNCTION: 33,
  SERVO2_FUNCTION: 34,
  SERVO3_FUNCTION: 35,
  SERVO4_FUNCTION: 36,
  SERVO8_FUNCTION: 31,
};

describe("which helicopter this is", () => {
  it("only heli firmware has H_RSC_MODE", () => {
    expect(heliFrame("ardupilot", P({ FRAME_CLASS: 1, MOT_SPIN_MIN: 0.15 }))).toBeNull();
    expect(heliFrame("px4", P(SINGLE))).toBeNull();
    expect(heliFrame("ardupilot", P(SINGLE))).toBe("single");
    expect(heliFrame("ardupilot", P({ H_RSC_MODE: 1, H_SW_TYPE: 3, H_SW2_TYPE: 3, H_DUAL_MODE: 0 }))).toBe("dual");
    expect(heliFrame("ardupilot", P({ H_RSC_MODE: 1, H_COL_MIN: 1250 }))).toBe("quad");
  });
  it("a helicopter can't arm and take off in one step (rotor run-up on the RC interlock)", () => {
    expect(armsAndTakesOffInOneStep("ardupilot", 2, P(SINGLE))).toBe(false);
    expect(armsAndTakesOffInOneStep("ardupilot", 2, P({ H_RSC_MODE: 1, H_COL_MIN: 1250 }))).toBe(false);
    expect(armsAndTakesOffInOneStep("ardupilot", 2, P({ FRAME_CLASS: 1, MOT_SPIN_MIN: 0.15 }))).toBe(true);
    expect(armsAndTakesOffInOneStep("px4", 4, P(SINGLE))).toBe(true);
    expect(armsAndTakesOffInOneStep(null, null, {})).toBe(true);
    // Before its parameters load, a heli says so in its HEARTBEAT.
    expect(armsAndTakesOffInOneStep("ardupilot", 4, {})).toBe(false);
    expect(armsAndTakesOffInOneStep("ardupilot", 2, {})).toBe(true);
  });
  it("pages show only on heli frames; HeliQuad has no tail page", () => {
    expect(heliPageApplies("heliSwash", "ardupilot", P({ FRAME_CLASS: 1 }))).toBe(false);
    for (const page of ["heliSwash", "heliRotor", "heliTail"] as const) expect(heliPageApplies(page, "ardupilot", P(SINGLE))).toBe(true);
    const quad = P({ H_RSC_MODE: 1, H_COL_MIN: 1250, H_COL_MAX: 1750 });
    expect(heliPageApplies("heliSwash", "ardupilot", quad)).toBe(true);
    expect(heliPageApplies("heliTail", "ardupilot", quad)).toBe(false);
  });
});

describe("swashplate mixers (ArduPilot AP_MotorsHeli_Swash)", () => {
  it("H3-120: servos at -60, 60 and 180 on Motor1-3", () => {
    const s = swashServos(P(SINGLE), "single");
    expect(s.map((x) => [x.fn, x.angle])).toEqual([
      [33, -60],
      [34, 60],
      [35, 180],
    ]);
    // add_servo_angle: roll = cos(angle + 90), pitch = cos(angle).
    expect(s[0].roll).toBeCloseTo(0.866, 3);
    expect(s[0].pitch).toBeCloseTo(0.5, 3);
    expect(s[2].roll).toBeCloseTo(0, 3);
    expect(s[2].pitch).toBeCloseTo(-1, 3);
  });
  it("H3-140 is a pure mixer at -45/45/180", () => {
    const s = swashServos(P({ ...SINGLE, H_SW_TYPE: 2 }), "single");
    expect(s.map((x) => x.angle)).toEqual([-45, 45, 180]);
    expect(s.map((x) => [x.roll, x.pitch, x.collective])).toEqual([
      [1, 1, 1],
      [-1, 1, 1],
      [0, -1, 1],
    ]);
  });
  it("H1 drives roll, pitch and collective with one servo each", () => {
    const s = swashServos(P({ ...SINGLE, H_SW_TYPE: 1 }), "single");
    expect(s.map((x) => x.angle)).toEqual([-90, 0, null]);
    expect(s[2].collective).toBe(1);
  });
  it("H4 plates use Motor5 for the fourth servo on a single rotor", () => {
    const s = swashServos(P({ ...SINGLE, H_SW_TYPE: 4 }), "single");
    expect(s.map((x) => x.fn)).toEqual([33, 34, 35, 37]);
    expect(s.map((x) => x.angle)).toEqual([-90, 90, 180, 0]);
    expect(swashServos(P({ ...SINGLE, H_SW_TYPE: 5 }), "single").map((x) => x.angle)).toEqual([-45, 45, -135, 135]);
  });
  it("H3 generic takes its positions and phase angle from the parameters", () => {
    const s = swashServos(P({ ...SINGLE, H_SW_TYPE: 0, H_SW_H3_SV1_POS: -90, H_SW_H3_SV2_POS: 90, H_SW_H3_SV3_POS: 180, H_SW_H3_PHANG: 10 }), "single");
    expect(s.map((x) => x.angle)).toEqual([-100, 80, 170]);
  });
  it("dual rotors: plate 1 on Motor1-3, plate 2 on Motor4-6", () => {
    const p = P({ H_RSC_MODE: 1, H_SW_TYPE: 3, H_SW2_TYPE: 3, H_DUAL_MODE: 0 });
    expect(swashServos(p, "dual", 1).map((x) => x.fn)).toEqual([33, 34, 35]);
    expect(swashServos(p, "dual", 2).map((x) => x.fn)).toEqual([36, 37, 38]);
    expect(swashServos(p, "quad", 1)).toEqual([]);
  });
});

describe("collective", () => {
  const p = P(SINGLE);
  it("maps PWM to blade pitch and back", () => {
    expect(bladePitch(p, 1460)).toBeCloseTo(-2);
    expect(bladePitch(p, 1740)).toBeCloseTo(12);
    expect(bladePitch(p, 1600)).toBeCloseTo(5);
    expect(collectivePwm(p, 0)).toBeCloseTo(1500);
    expect(collectivePwm(p, bladePitch(p, 1555)!)).toBeCloseTo(1555);
  });
});

describe("heli checks", () => {
  const keys = (o: Record<string, number>) => heliIssues("ardupilot", P(o)).map((i) => i.key);
  it("a set-up heli has nothing to fix, and every page gets a tick", () => {
    expect(keys(SINGLE)).toEqual([]);
    expect(heliStatus("ardupilot", P(SINGLE))).toEqual({ heliSwash: true, heliRotor: true, heliTail: true });
  });
  it("mirrors ArduPilot's heli arming checks", () => {
    const blocking = (o: Record<string, number>) =>
      heliIssues("ardupilot", P({ ...SINGLE, ...o }))
        .filter((i) => i.blocks)
        .map((i) => i.key);
    expect(blocking({ H_SV_MAN: 2 })).toEqual([]);
    expect(keys({ ...SINGLE, H_SV_MAN: 2 })).toEqual(["servoManual"]);
    expect(blocking({ H_COL_ANG_MIN: -90, H_COL_ANG_MAX: 90 })).toEqual(["angMinUnset", "angMaxUnset"]);
    expect(blocking({ H_RSC_MODE: 0 })).toEqual(["rscMode"]);
    expect(blocking({ H_RSC_SETPOINT: 5 })).toEqual(["setpointRange"]);
    expect(blocking({ H_RSC_RUNUP_TIME: 1 })).toEqual(["runup"]);
    expect(blocking({ H_SW_TYPE: 0, H_SW_H3_PHANG: 40 })).toEqual(["phaseRange"]);
    expect(blocking({ H_GYR_GAIN: 1200 })).toEqual(["gainRange"]);
    expect(blocking({ H_TAIL_SPEED: 120 })).toEqual(["tailSpeedRange"]);
    expect(heliStatus("ardupilot", P({ ...SINGLE, H_RSC_RUNUP_TIME: 1 })).heliRotor).toBe(false);
  });
  it("flags outputs nobody drives", () => {
    expect(keys({ ...SINGLE, SERVO8_FUNCTION: 0 })).toEqual(["rscOutput"]);
    expect(keys({ ...SINGLE, SERVO2_FUNCTION: 0 })).toEqual(["swashOutputs"]);
    expect(heliIssues("ardupilot", P({ ...SINGLE, SERVO2_FUNCTION: 0 }))[0].vars).toEqual({ list: "Motor2" });
    expect(keys({ ...SINGLE, H_TAIL_TYPE: 1 })).toEqual(["gyroOutput"]);
    expect(keys({ ...SINGLE, H_TAIL_TYPE: 2 })).toEqual(["tailRscOutput"]);
    expect(keys({ ...SINGLE, H_SW_TYPE: 4 })).toEqual(["swashOutputs"]);
  });
  it("flags a collective range that is upside down or a falling throttle curve", () => {
    expect(keys({ ...SINGLE, H_COL_MIN: 1800 })).toContain("colOrder");
    expect(keys({ ...SINGLE, H_COL_ZERO_THRST: -5 })).toContain("zeroOutside");
    expect(keys({ ...SINGLE, H_RSC_MODE: 3, H_RSC_THRCRV_50: 20 })).toContain("curveFalls");
    // Only throttle curve modes use it.
    expect(keys({ ...SINGLE, H_RSC_MODE: 2, H_RSC_THRCRV_50: 20 })).not.toContain("curveFalls");
  });
  it("nothing on multicopters", () => {
    expect(heliIssues("ardupilot", P({ FRAME_CLASS: 1, H_SV_MAN: 1 }))).toEqual([]);
    expect(heliStatus("ardupilot", P({ FRAME_CLASS: 1 }))).toEqual({});
  });
  it("the frame step counts a heli frame as set", () => {
    expect(ardupilotStatus(P(SINGLE)).frame).toBe(true);
  });
});

describe("helpers", () => {
  it("throttle curve needs all five points", () => {
    expect(throttleCurve(P(SINGLE))).toEqual([25, 32, 38, 50, 100]);
    expect(throttleCurve(P({ H_RSC_THRCRV_0: 1 }))).toBeNull();
  });
  it("tail outputs per tail type", () => {
    expect(tailFunctions(0)).toEqual([36]);
    expect(tailFunctions(1)).toEqual([36, 39]);
    expect(tailFunctions(2)).toEqual([36, 32]);
    expect(tailFunctions(3)).toEqual([36]);
  });
});

describe("heli flight modes", () => {
  const copterModes = ["STABILIZE", "ALT_HOLD", "LOITER", "SPORT", "FLIP", "THROW", "AUTOROTATE"].map((name, i) => ({ custom_mode: i, name }));
  const heliParams = { H_RSC_MODE: { value: 1 }, H_SW_TYPE: { value: 3 } };

  it("knows a heli by its parameters, or by its heartbeat before they load", () => {
    expect(isHeli("ardupilot", 2, heliParams)).toBe(true);
    expect(isHeli("ardupilot", 4, {})).toBe(true);
    expect(isHeli("ardupilot", 2, {})).toBe(false);
    expect(isHeli("px4", 4, {})).toBe(false);
  });

  it("drops Throw, Flip and Sport on a heli only", () => {
    expect(pilotModes(copterModes, true).map((m) => m.name)).toEqual(["STABILIZE", "ALT_HOLD", "LOITER", "AUTOROTATE"]);
    expect(pilotModes(copterModes, false)).toBe(copterModes);
  });
});

describe("heli motor interlock", () => {
  const H = { ...SINGLE, H_RSC_MODE: 2, RC8_OPTION: 32 };
  const rc = (ch8: number) => [1500, 1500, 1000, 1500, 1800, 1000, 1000, ch8];
  it("reads the RC switch set to motor interlock the way ArduCopter does", () => {
    expect(interlock("ardupilot", 4, P(H), rc(1000))).toEqual({ ch: 8, on: false });
    expect(interlock("ardupilot", 4, P(H), rc(1500))).toEqual({ ch: 8, on: true });
    expect(interlock("ardupilot", 4, P(H), rc(2000))).toEqual({ ch: 8, on: true });
  });
  it("follows a reversed switch only when RC_OPTIONS allows it", () => {
    expect(interlock("ardupilot", 4, P({ ...H, RC8_REVERSED: 1 }), rc(1000))).toEqual({ ch: 8, on: false });
    expect(interlock("ardupilot", 4, P({ ...H, RC8_REVERSED: 1, RC_OPTIONS: 128 }), rc(1000))).toEqual({ ch: 8, on: true });
    expect(interlock("ardupilot", 4, P({ ...H, RC8_REVERSED: 1, RC_OPTIONS: 128 }), rc(2000))).toEqual({ ch: 8, on: false });
  });
  it("can't tell without a switch, an RC signal, in passthrough or on a multicopter", () => {
    expect(interlock("ardupilot", 4, P({ ...SINGLE, H_RSC_MODE: 2 }), rc(1000))).toBeNull();
    expect(interlock("ardupilot", 4, P(H), rc(0))).toBeNull();
    expect(interlock("ardupilot", 4, P({ ...H, H_RSC_MODE: 1 }), rc(1000))).toBeNull();
    expect(interlock("ardupilot", 2, P({ FRAME_CLASS: 1, RC8_OPTION: 32 }), rc(1000))).toBeNull();
  });
});
