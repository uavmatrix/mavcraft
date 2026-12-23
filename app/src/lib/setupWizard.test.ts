import { describe, expect, it } from "vitest";
import {
  failsafeWarning,
  firstOpen,
  markHidden,
  markNext,
  markSkip,
  nextStep,
  openSteps,
  prevStep,
  progress,
  shouldRemind,
  stepState,
  fleetKey,
  identified,
  vehicleKey,
  wizardSteps,
  type VehicleRecord,
} from "./setupWizard";

const ps = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));
const none: VehicleRecord = { reviewed: [], skipped: [], hidden: "" };

// A freshly flashed ArduCopter 4.6 board.
const freshCopter = ps({
  FRAME_CLASS: 0, FRAME_TYPE: 1, INS_ACCOFFS_X: 0, INS_ACCOFFS_Y: 0, INS_ACCOFFS_Z: 0, COMPASS_OFS_X: 0, COMPASS_OFS_Y: 0, COMPASS_OFS_Z: 0,
  COMPASS_USE: 1, RC1_MIN: 1100, RC1_MAX: 1900, ARMING_CHECK: 1, BATT_MONITOR: 0, FS_THR_ENABLE: 1, BATT_FS_LOW_ACT: 0, FLTMODE_CH: 5,
});
const copter = { firmware: "ardupilot" as const, class: "copter" as const, vtol: "no", sysid: 1 };

describe("setup wizard steps", () => {
  it("walks a copter through every core step in order", () => {
    expect(wizardSteps(copter, freshCopter)).toEqual(["frame", "accel", "compass", "radio", "modes", "battery", "failsafe", "motors", "arming"]);
  });

  it("leaves out motor test on a fixed-wing plane, but not on a QuadPlane", () => {
    const plane = { ...copter, class: "plane" as const };
    const p = ps({ INS_ACCOFFS_X: 0, COMPASS_OFS_X: 0, RC1_MIN: 1100, ARMING_CHECK: 1, BATT_MONITOR: 4, THR_FAILSAFE: 1 });
    expect(wizardSteps(plane, p)).not.toContain("motors");
    expect(wizardSteps({ ...plane, vtol: "yes" }, p)).toContain("motors");
    // A plane has no FRAME_CLASS, but the page still shows the board orientation.
    expect(wizardSteps(plane, p)).toContain("frame");
  });

  it("drops the compass when every compass is turned off (balloons, rockets)", () => {
    const p = ps({ ...Object.fromEntries(Object.entries(freshCopter).map(([k, v]) => [k, v!.value])), COMPASS_USE: 0, COMPASS_USE2: 0, COMPASS_USE3: 0 });
    expect(wizardSteps(copter, p)).not.toContain("compass");
  });

  it("has no mode switch step on a Sub, and nothing for an unknown autopilot", () => {
    expect(wizardSteps({ ...copter, class: "sub" }, freshCopter)).not.toContain("modes");
    expect(wizardSteps({ ...copter, firmware: "generic" as never }, freshCopter)).toEqual([]);
  });

  it("skips the battery step when the board has no battery monitor", () => {
    const p = { ...freshCopter };
    delete p.BATT_MONITOR;
    expect(wizardSteps(copter, p)).not.toContain("battery");
  });

  it("reads PX4's steps", () => {
    const px4 = { firmware: "px4" as const, class: "copter" as const, vtol: "no", sysid: 1 };
    const p = ps({ SYS_AUTOSTART: 0, CAL_ACC0_ID: 0, CAL_MAG0_ID: 0, SYS_HAS_MAG: 1, RC1_MIN: 1000, RC1_MAX: 2000, RC_MAP_FLTMODE: 0, BAT1_SOURCE: 0 });
    const steps = wizardSteps(px4, p);
    expect(steps).toEqual(["frame", "accel", "compass", "radio", "modes", "battery", "failsafe", "motors", "arming"]);
    expect(openSteps(steps, "px4", p, none)).toEqual(["frame", "accel", "compass", "radio", "modes"]);
  });
});

describe("step states", () => {
  const steps = wizardSteps(copter, freshCopter);

  it("flags the checks a fresh board fails and leaves review steps to do", () => {
    const st = Object.fromEntries(steps.map((s) => [s, stepState(s, "ardupilot", freshCopter, none)]));
    expect(st).toEqual({ frame: "needed", accel: "needed", compass: "needed", radio: "needed", modes: "todo", battery: "todo", failsafe: "todo", motors: "todo", arming: "done" });
    expect(progress(steps, "ardupilot", freshCopter, none)).toEqual({ done: 1, total: 9 });
    expect(firstOpen(steps, "ardupilot", freshCopter, none)).toBe("frame");
  });

  it("marks a check done from the parameters, whatever the user clicked", () => {
    const calibrated = { ...freshCopter, ...ps({ INS_ACCOFFS_X: 0.03 }) };
    expect(stepState("accel", "ardupilot", calibrated, markSkip(none, "accel"))).toBe("done");
    // Next on an uncalibrated sensor doesn't pretend it is done.
    expect(stepState("accel", "ardupilot", freshCopter, markNext(none, "accel"))).toBe("needed");
  });

  it("counts review steps once the user goes past them, and keeps skips visible", () => {
    let r = markNext(none, "modes");
    r = markSkip(r, "battery");
    expect(stepState("modes", "ardupilot", freshCopter, r)).toBe("done");
    expect(stepState("battery", "ardupilot", freshCopter, r)).toBe("skipped");
    // Coming back and pressing Next un-skips it.
    r = markNext(r, "battery");
    expect(stepState("battery", "ardupilot", freshCopter, r)).toBe("done");
    expect(r.skipped).toEqual([]);
  });

  it("a skipped calibration stops counting as open", () => {
    const r = markSkip(none, "radio");
    expect(openSteps(steps, "ardupilot", freshCopter, r)).toEqual(["frame", "accel", "compass"]);
  });

  it("4.7 arming checks: ARMING_SKIPCHK -1 means all off", () => {
    const p = { ...freshCopter, ...ps({ ARMING_SKIPCHK: -1 }) };
    delete p.ARMING_CHECK;
    expect(stepState("arming", "ardupilot", p, none)).toBe("needed");
  });
});

describe("top bar reminder", () => {
  const steps = wizardSteps(copter, freshCopter);

  it("shows on a fresh board, and never on a set-up one", () => {
    expect(shouldRemind(steps, "ardupilot", freshCopter, none)).toBe(true);
    const done = { ...freshCopter, ...ps({ FRAME_CLASS: 1, INS_ACCOFFS_X: 0.02, COMPASS_OFS_X: 12, RC1_MIN: 982, RC1_MAX: 2006 }) };
    expect(shouldRemind(steps, "ardupilot", done, none)).toBe(false);
  });

  it("Finish hides it until a different step needs doing", () => {
    const open = openSteps(steps, "ardupilot", freshCopter, none);
    const r = markHidden(none, open);
    expect(shouldRemind(steps, "ardupilot", freshCopter, r)).toBe(false);
    // The compass gets calibrated: the open set changes and the chip comes back for what is left.
    const lessOpen = { ...freshCopter, ...ps({ COMPASS_OFS_X: 30 }) };
    expect(shouldRemind(steps, "ardupilot", lessOpen, r)).toBe(true);
  });

  it("keys records by firmware, class and system id", () => {
    expect(vehicleKey(copter)).toBe("ardupilot:copter:1");
    expect(vehicleKey({ ...copter, sysid: 7, class: "plane" })).toBe("ardupilot:plane:7");
    // Two drones with the same id are told apart by their flight controllers.
    expect(vehicleKey(copter, "fc:3a001f")).toBe("fc:3a001f");
    expect(vehicleKey(copter, "sys:ardupilot/copter/1")).toBe("ardupilot:copter:1");
  });

  it("waits until the vehicle on this id is known", () => {
    // Not asked since it connected: the logbook may still name the last one.
    expect(identified(1, null, [])).toBe(false);
    expect(identified(1, 2, [])).toBe(false);
    // Its serial is on its way.
    expect(identified(1, 1, [1])).toBe(false);
    expect(identified(1, 1, [2])).toBe(true);
    // Not in the app (no logbook).
    expect(identified(1, 1, undefined)).toBe(true);
  });

  it("doesn't use the last vehicle's key when this one never says who it is", () => {
    const fleet = { "1": "fc:3a001f" };
    expect(fleetKey({ fleet, unsure: [] }, 1)).toBe("fc:3a001f");
    expect(fleetKey({ fleet, unsure: [2] }, 1)).toBe("fc:3a001f");
    expect(vehicleKey(copter, fleetKey({ fleet, unsure: [1] }, 1))).toBe("ardupilot:copter:1");
    expect(fleetKey(null, 1)).toBeUndefined();
  });
});

describe("navigation", () => {
  const steps = wizardSteps(copter, freshCopter);
  it("moves forward and back, and ends on the review", () => {
    expect(nextStep(steps, "frame")).toBe("accel");
    expect(nextStep(steps, "arming")).toBeNull();
    expect(prevStep(steps, "frame")).toBeNull();
    expect(prevStep(steps, "accel")).toBe("frame");
    expect(prevStep(steps, "review")).toBe("arming");
  });
});

describe("failsafe warning", () => {
  it("warns when neither RC loss nor low battery does anything", () => {
    expect(failsafeWarning("ardupilot", ps({ FS_THR_ENABLE: 0, BATT_FS_LOW_ACT: 0 }))).toBe(true);
    expect(failsafeWarning("ardupilot", ps({ FS_THR_ENABLE: 1, BATT_FS_LOW_ACT: 0 }))).toBe(false);
    expect(failsafeWarning("ardupilot", ps({ THR_FAILSAFE: 0, BATT_FS_LOW_ACT: 2 }))).toBe(false);
    expect(failsafeWarning("ardupilot", {})).toBe(false);
    expect(failsafeWarning("px4", ps({ FS_THR_ENABLE: 0 }))).toBe(false);
  });
});

describe("traditional helicopter", () => {
  // Heli firmware: swashplate, rotor and tail pages instead of a motor test.
  const heli = ps({
    ...Object.fromEntries(Object.entries(freshCopter).map(([k, v]) => [k, v!.value])),
    FRAME_CLASS: 6, H_RSC_MODE: 2, H_RSC_SETPOINT: 66, H_SW_TYPE: 3, H_COL_MIN: 1460, H_COL_MAX: 1740, H_TAIL_TYPE: 0,
  });

  it("swaps the motor test for swashplate, rotor and tail", () => {
    const steps = wizardSteps(copter, heli);
    expect(steps).toEqual(["frame", "accel", "compass", "radio", "modes", "battery", "failsafe", "heliSwash", "heliRotor", "heliTail", "arming"]);
  });

  it("reads the heli steps from the vehicle's own heli checks", () => {
    for (const s of ["heliSwash", "heliRotor", "heliTail"] as const) {
      expect(["done", "needed"]).toContain(stepState(s, "ardupilot", heli, none));
    }
  });
});

describe("plane and QuadPlane steps", () => {
  const base = { INS_ACCOFFS_X: 0.1, COMPASS_OFS_X: 5, COMPASS_USE: 1, RC1_MIN: 990, RC1_MAX: 2010, ARMING_CHECK: 1, BATT_MONITOR: 4, RTL_ALTITUDE: 100, SERVO1_FUNCTION: 4, SERVO2_FUNCTION: 19 };
  const plane = { firmware: "ardupilot" as const, class: "plane" as const, vtol: "no", sysid: 1 };
  const quad = { ...plane, vtol: "yes" };

  it("asks a plain plane about VTOL and adds servo outputs and RTL altitude", () => {
    const p = ps({ ...base, Q_ENABLE: 0, SCHED_LOOP_RATE: 50 });
    expect(wizardSteps(plane, p)).toEqual(["vtol", "frame", "accel", "compass", "radio", "servos", "surfaces", "modes", "battery", "failsafe", "rtl", "arming"]);
    // AUTOTUNE comes last: it is flown.
    expect(wizardSteps(plane, { ...p, AUTOTUNE_LEVEL: { value: 6 } }).at(-1)).toBe("planeAutotune");
    // Copters are unchanged.
    expect(wizardSteps(copter, freshCopter)).not.toContain("servos");
  });

  it("gives a QuadPlane the lift motor, loop rate, first hover and Quicktune steps", () => {
    const p = ps({ ...base, Q_ENABLE: 1, SCHED_LOOP_RATE: 300, Q_M_PWM_TYPE: 0, Q_M_SPIN_ARM: 0.1, Q_M_SPIN_MIN: 0.15, QWIK_ENABLE: 0 });
    const steps = wizardSteps(quad, p);
    expect(steps).toEqual(["frame", "accel", "compass", "radio", "servos", "surfaces", "modes", "battery", "failsafe", "rtl", "esc", "motors", "loopRate", "arming", "firstHover", "quicktune"]);
    expect(stepState("loopRate", "ardupilot", p, none)).toBe("done");
    expect(stepState("esc", "ardupilot", p, none)).toBe("todo");
    // Built without Quicktune: no step.
    expect(wizardSteps(quad, ps({ ...base, Q_ENABLE: 1, SCHED_LOOP_RATE: 300, Q_M_PWM_TYPE: 0 }))).not.toContain("quicktune");
  });

  it("flags the steps ArduPlane would refuse to arm with", () => {
    const p = ps({ ...base, Q_ENABLE: 1, SCHED_LOOP_RATE: 50, Q_M_PWM_TYPE: 0, Q_M_SPIN_ARM: 0.2, Q_M_SPIN_MIN: 0.15, SERVO5_FUNCTION: 33, SERVO9_FUNCTION: 33 });
    const steps = wizardSteps(quad, p);
    expect(openSteps(steps, "ardupilot", p, none)).toEqual(["servos", "esc", "loopRate"]);
    expect(shouldRemind(steps, "ardupilot", p, none)).toBe(true);
  });
});
