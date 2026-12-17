import { describe, expect, it } from "vitest";
import {
  asksVtol,
  duplicateMotors,
  escCalKind,
  escIssues,
  isDigitalPwmType,
  firstHoverWrites,
  isQuadPlane,
  liftMotors,
  loopRateCheck,
  motorPrefix,
  QUADPLANE_FRAME_CLASSES,
  quicktuneChannels,
  rtlParam,
  SAFE_TRAVEL,
  servosCheck,
  singleDualWrites,
  needsTiltTypeAfterRead,
  surfaceOutputs,
  tiltMotors,
  toggleTiltMotor,
  travelWrites,
  vtolIssue,
} from "./planeSetup";

const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));

describe("plane setup rules", () => {
  it("tells a QuadPlane from a plain plane", () => {
    expect(isQuadPlane("ardupilot", "plane", P({ Q_ENABLE: 1 }))).toBe(true);
    expect(isQuadPlane("ardupilot", "plane", P({ Q_ENABLE: 0 }))).toBe(false);
    expect(isQuadPlane("ardupilot", "copter", P({ Q_ENABLE: 1 }))).toBe(false);
    expect(asksVtol("ardupilot", "plane", P({ Q_ENABLE: 0 }))).toBe(true);
    // Firmware built without QuadPlane: no question to ask.
    expect(asksVtol("ardupilot", "plane", P({}))).toBe(false);
  });

  it("offers only the Q_FRAME_CLASS values QuadPlane::setup() accepts", () => {
    expect(QUADPLANE_FRAME_CLASSES).not.toContain(0);
    expect(QUADPLANE_FRAME_CLASSES).not.toContain(12);
    expect(QUADPLANE_FRAME_CLASSES).toContain(10);
  });

  it("warns about a motor on two outputs, but not a twin's shared Throttle", () => {
    const p = P({ SERVO1_FUNCTION: 33, SERVO5_FUNCTION: 33, SERVO3_FUNCTION: 70, SERVO9_FUNCTION: 70, SERVO6_FUNCTION: 73, SERVO7_FUNCTION: 73 });
    expect(duplicateMotors(p)).toEqual([
      { fn: 33, outs: [1, 5] },
      { fn: 73, outs: [6, 7] },
    ]);
    expect(servosCheck(p)).toBe(false);
    expect(duplicateMotors(P({ SERVO3_FUNCTION: 70, SERVO4_FUNCTION: 70 }))).toEqual([]);
  });

  it("writes only the travel values that differ, on control surfaces only", () => {
    const p = P({
      SERVO1_FUNCTION: 4,
      SERVO1_MIN: 1100,
      SERVO1_TRIM: 1500,
      SERVO1_MAX: 1900,
      SERVO2_FUNCTION: 19,
      SERVO2_MIN: 1400,
      SERVO2_TRIM: 1500,
      SERVO2_MAX: 1600,
      SERVO3_FUNCTION: 70,
      SERVO3_MIN: 1000,
      SERVO3_TRIM: 1000,
      SERVO3_MAX: 2000,
    });
    expect(travelWrites(p, SAFE_TRAVEL)).toEqual([
      ["SERVO1_MIN", 1400],
      ["SERVO1_MAX", 1600],
    ]);
  });

  it("finds tilt and tailsitter mismatches, most serious first", () => {
    expect(vtolIssue(P({ Q_ENABLE: 0, Q_TILT_ENABLE: 1, Q_TAILSIT_ENABLE: 1 }))).toBeNull();
    expect(vtolIssue(P({ Q_ENABLE: 1, Q_TILT_ENABLE: 1, Q_TAILSIT_ENABLE: 1 }))).toBe("bothOn");
    expect(vtolIssue(P({ Q_ENABLE: 1, Q_FRAME_CLASS: 10, Q_TILT_ENABLE: 0, Q_TAILSIT_ENABLE: 0 }))).toBe("singleDualChoose");
    expect(vtolIssue(P({ Q_ENABLE: 1, Q_FRAME_CLASS: 10, Q_TILT_ENABLE: 1, Q_TAILSIT_ENABLE: 0, Q_TILT_TYPE: 0, Q_TILT_MASK: 3 }))).toBe("singleDualChoose");
    expect(vtolIssue(P({ Q_ENABLE: 1, Q_FRAME_CLASS: 10, Q_TILT_ENABLE: 1, Q_TAILSIT_ENABLE: 0, Q_TILT_TYPE: 3, Q_TILT_MASK: 0 }))).toBeNull();
    expect(vtolIssue(P({ Q_ENABLE: 1, Q_FRAME_CLASS: 10, Q_TILT_ENABLE: 0, Q_TAILSIT_ENABLE: 1 }))).toBeNull();
    expect(vtolIssue(P({ Q_ENABLE: 1, Q_FRAME_CLASS: 1, Q_TILT_ENABLE: 0, Q_TAILSIT_ENABLE: 0, SERVO9_FUNCTION: 41 }))).toBe("tiltOff");
    expect(vtolIssue(P({ Q_ENABLE: 1, Q_FRAME_CLASS: 1, Q_TILT_ENABLE: 1, Q_TAILSIT_ENABLE: 0, Q_TILT_TYPE: 0, Q_TILT_MASK: 0 }))).toBe("tiltMaskEmpty");
    // An empty mask is worth a note but doesn't block the step.
    expect(servosCheck(P({ Q_ENABLE: 1, Q_TILT_ENABLE: 1, Q_TILT_TYPE: 0, Q_TILT_MASK: 0 }))).toBeUndefined();
  });

  it("switches the other mode off before turning one on, writing only what differs", () => {
    const p = P({ Q_TILT_ENABLE: 0, Q_TAILSIT_ENABLE: 1 });
    expect(singleDualWrites(p, "tailsitter")).toEqual([]);
    expect(singleDualWrites(p, "bicopter")).toEqual([
      ["Q_TAILSIT_ENABLE", 0],
      ["Q_TILT_ENABLE", 1],
    ]);
    // Once tilt is on and read again, Q_TILT_TYPE shows and gets the bicopter value.
    expect(singleDualWrites(P({ Q_TILT_ENABLE: 1, Q_TAILSIT_ENABLE: 0, Q_TILT_TYPE: 0 }), "bicopter")).toEqual([["Q_TILT_TYPE", 3]]);
    // Hidden Q_TILT_TYPE: the page reads the list again and writes it before any reboot.
    expect(needsTiltTypeAfterRead(p, "bicopter")).toBe(true);
    expect(needsTiltTypeAfterRead(p, "tailsitter")).toBe(false);
    expect(needsTiltTypeAfterRead(P({ Q_TILT_TYPE: 3 }), "bicopter")).toBe(false);
  });

  it("counts differential spoilers as control surfaces", () => {
    expect(surfaceOutputs(P({ SERVO1_FUNCTION: 16, SERVO2_FUNCTION: 17, SERVO3_FUNCTION: 86, SERVO4_FUNCTION: 87, SERVO5_FUNCTION: 70 }))).toEqual([1, 2, 3, 4]);
  });

  it("reads and toggles the tilt mask and the lift motors", () => {
    expect(tiltMotors(0b101)).toEqual([1, 3]);
    expect(toggleTiltMotor(0b101, 2)).toBe(0b111);
    expect(toggleTiltMotor(0b111, 1)).toBe(0b110);
    expect(liftMotors(P({ SERVO5_FUNCTION: 33, SERVO6_FUNCTION: 34, SERVO9_FUNCTION: 82, SERVO1_FUNCTION: 4 }))).toEqual([1, 2, 9]);
  });

  it("mirrors the motor arming checks", () => {
    expect(escIssues("Q_M_", P({ Q_M_SPIN_ARM: 0.1, Q_M_SPIN_MIN: 0.15, Q_M_PWM_MIN: 1000, Q_M_PWM_MAX: 2000, Q_M_PWM_TYPE: 0 }))).toEqual([]);
    expect(escIssues("Q_M_", P({ Q_M_SPIN_ARM: 0.2, Q_M_SPIN_MIN: 0.15 }))).toEqual(["spinArmAboveMin"]);
    expect(escIssues("Q_M_", P({ Q_M_SPIN_ARM: 0.1, Q_M_SPIN_MIN: 0.35 }))).toEqual(["spinMinHigh"]);
    // 0.3 arrives as float32 widened (0.30000001192...): ArduPilot compares in float and accepts it (Plane-4.6.2 SITL); 0.30001 fails.
    expect(escIssues("Q_M_", P({ Q_M_SPIN_ARM: 0.1, Q_M_SPIN_MIN: Math.fround(0.3) }))).toEqual([]);
    expect(escIssues("Q_M_", P({ Q_M_SPIN_ARM: 0.1, Q_M_SPIN_MIN: Math.fround(0.30001) }))).toEqual(["spinMinHigh"]);
    expect(escIssues("MOT_", P({ MOT_PWM_MIN: 0, MOT_PWM_MAX: 2000, MOT_PWM_TYPE: 0 }))).toEqual(["pwmRange"]);
    // DShot resets the range at boot, so the stored values don't matter.
    expect(escIssues("Q_M_", P({ Q_M_PWM_MIN: 0, Q_M_PWM_MAX: 2000, Q_M_PWM_TYPE: 6 }))).toEqual([]);
    expect(motorPrefix(P({ Q_M_PWM_TYPE: 0 }))).toBe("Q_M_");
    expect(motorPrefix(P({ MOT_PWM_TYPE: 0 }))).toBe("MOT_");
  });

  it("checks the loop rate, the first-hover values, the Quicktune switch and the RTL parameter", () => {
    expect(loopRateCheck(P({ SCHED_LOOP_RATE: 50 }))).toBe(false);
    expect(loopRateCheck(P({ SCHED_LOOP_RATE: 100 }))).toBe(true);
    expect(loopRateCheck(P({}))).toBeUndefined();
    expect(firstHoverWrites(P({ Q_A_THR_MIX_MAN: 0.1, Q_M_THST_HOVER: 0.35 }))).toEqual([["Q_M_THST_HOVER", 0.25]]);
    expect(firstHoverWrites(P({ Q_A_THR_MIX_MAN: 0.10000000149, Q_M_THST_HOVER: 0.25 }))).toEqual([]);
    expect(quicktuneChannels(P({ RC6_OPTION: 0, RC7_OPTION: 181 }))).toEqual([7]);
    expect(rtlParam(P({ RTL_ALTITUDE: 100 }))).toEqual({ name: "RTL_ALTITUDE", scale: 1 });
    expect(rtlParam(P({ ALT_HOLD_RTL: 10000 }))).toEqual({ name: "ALT_HOLD_RTL", scale: 0.01 });
    expect(rtlParam(P({}))).toBeNull();
  });
});

describe("isDigitalPwmType per vehicle", () => {
  it("Copter and QuadPlane DShot is 4-7", () => {
    expect([3, 4, 7, 8].map((v) => isDigitalPwmType(v, "copter"))).toEqual([false, true, true, false]);
    expect(isDigitalPwmType(4, "plane")).toBe(true);
  });
  it("Rover DShot is 5-8 (4 is BrushedBiPolar)", () => {
    expect([4, 5, 8].map((v) => isDigitalPwmType(v, "rover"))).toEqual([false, true, true]);
    expect(isDigitalPwmType(4, "boat")).toBe(false);
  });
});

describe("escCalKind", () => {
  it("offers ESC_CALIBRATION only where the firmware has it", () => {
    // ArduCopter.
    expect(escCalKind(P({ MOT_PWM_TYPE: 0, ESC_CALIBRATION: 0 }), false)).toBe("onBoot");
    // ArduRover: MOT_PWM_TYPE but no ESC_CALIBRATION.
    expect(escCalKind(P({ MOT_PWM_TYPE: 0, MOT_PWM_MIN: 1000 }), false)).toBe("manual");
    // Plain ArduPlane: neither.
    expect(escCalKind(P({ THR_MAX: 100 }), false)).toBe("manual");
    // QuadPlane lift motors: Q_ESC_CAL.
    expect(escCalKind(P({ Q_M_PWM_TYPE: 0, Q_ESC_CAL: 0 }), false)).toBe("quadplane");
    expect(escCalKind(P({ MOT_PWM_TYPE: 6, ESC_CALIBRATION: 0 }), true)).toBe("dshot");
  });
});
