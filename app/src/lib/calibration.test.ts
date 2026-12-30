import { describe, expect, it } from "vitest";
import {
  ACCEL_FAILED,
  ACCEL_SUCCESS,
  accelOnPos,
  magOnProgress,
  magOnReport,
  magStartedAnyway,
  fixedYawDeg,
  MOT_IDLE,
  calAfterSwitch,
  motOnStatus,
  motOnText,
  captureRc,
  fitnessGrade,
  frameLayout,
  maskBits,
  modeSlot,
  motorCount,
  motorTestCount,
  motorTestSteps,
  turnedBy,
  motorPair,
  motorLetter,
  poseMatches,
  poseRotate,
  POSE_UPRIGHT,
  ACCEL_POSES,
  px4RadioIgnored,
  rcResults,
  setTrims,
  throttleTrim,
  type RcRange,
} from "./calibration";

describe("modeSlot", () => {
  it("maps the lowest band to slot 1", () => {
    expect(modeSlot(0)).toBe(1);
    expect(modeSlot(1230)).toBe(1);
  });
  it("switches to slot 2 at 1231 and stays through 1360", () => {
    expect(modeSlot(1231)).toBe(2);
    expect(modeSlot(1360)).toBe(2);
  });
  it("maps the middle bands", () => {
    expect(modeSlot(1361)).toBe(3);
    expect(modeSlot(1490)).toBe(3);
    expect(modeSlot(1491)).toBe(4);
    expect(modeSlot(1620)).toBe(4);
    expect(modeSlot(1621)).toBe(5);
  });
  it("maps the top band edges", () => {
    expect(modeSlot(1749)).toBe(5);
    expect(modeSlot(1750)).toBe(6);
    expect(modeSlot(2200)).toBe(6);
  });
});

describe("captureRc", () => {
  const blank: RcRange[] = [
    { min: 0, max: 0, trim: 0 },
    { min: 0, max: 0, trim: 0 },
  ];

  it("sets min, max and trim from the first sample", () => {
    expect(captureRc(blank, [1500, 1200], 2)).toEqual([
      { min: 1500, max: 1500, trim: 1500 },
      { min: 1200, max: 1200, trim: 1200 },
    ]);
  });

  it("widens min and max on later samples but keeps trim", () => {
    const first = captureRc(blank, [1500, 1500], 2);
    const next = captureRc(first, [1100, 1900], 2);
    expect(next[0]).toEqual({ min: 1100, max: 1500, trim: 1500 });
    expect(next[1]).toEqual({ min: 1500, max: 1900, trim: 1500 });
  });

  it("keeps the previous range when a channel reads 0 (no signal)", () => {
    const prev: RcRange[] = [{ min: 1100, max: 1900, trim: 1500 }];
    expect(captureRc(prev, [0], 1)).toEqual([{ min: 1100, max: 1900, trim: 1500 }]);
  });

  it("returns exactly count entries", () => {
    expect(captureRc(blank, [1500, 1500, 1500], 3)).toHaveLength(3);
    expect(captureRc(blank, [1500], 1)).toHaveLength(1);
  });
});

describe("setTrims", () => {
  const ranges: RcRange[] = [
    { min: 1000, max: 2000, trim: 1500 },
    { min: 1000, max: 2000, trim: 1500 },
    { min: 0, max: 0, trim: 0 },
  ];

  it("sets trim to the current sample", () => {
    const out = setTrims(ranges, [1600, 1400, 1234], 3);
    expect(out[0].trim).toBe(1600);
    expect(out[1].trim).toBe(1400);
  });

  it("clamps the trim into [min, max]", () => {
    const out = setTrims(ranges, [2500, 500, 0], 3);
    expect(out[0].trim).toBe(2000);
    expect(out[1].trim).toBe(1000);
  });

  it("trims the throttle channel at its minimum", () => {
    const out = setTrims(ranges, [1600, 1800, 0], 2);
    expect(out[0].trim).toBe(1600);
    expect(out[1].trim).toBe(1000);
  });

  it("trims a reversed throttle at its maximum and a centered one where it stands", () => {
    expect(setTrims(ranges, [1600, 1800, 0], 2, "max")[1].trim).toBe(2000);
    expect(setTrims(ranges, [1600, 1510, 0], 2, "stick")[1].trim).toBe(1510);
  });

  it("knows how each vehicle reads the throttle's trim", () => {
    const v = (value: number) => ({ value });
    expect(throttleTrim("ardupilot", "copter", {}, 3)).toBe("min");
    expect(throttleTrim("ardupilot", "copter", { RC3_REVERSED: v(1) }, 3)).toBe("max");
    // Rover::set_control_channels: channel_throttle->set_angle(100).
    expect(throttleTrim("ardupilot", "rover", {}, 3)).toBe("stick");
    expect(throttleTrim("ardupilot", "boat", { RC3_REVERSED: v(1) }, 3)).toBe("stick");
    // Plane::set_control_channels: an angle only with reverse thrust and no switch for it.
    expect(throttleTrim("ardupilot", "plane", { THR_MIN: v(0) }, 3)).toBe("min");
    expect(throttleTrim("ardupilot", "plane", { THR_MIN: v(-100) }, 3)).toBe("stick");
    expect(throttleTrim("ardupilot", "plane", { THR_MIN: v(-100), RC7_OPTION: v(64) }, 3)).toBe("min");
    // PX4 rc_update: centers the trim only at the minimum, or at the maximum when reversed.
    expect(throttleTrim("px4", "copter", { RC3_REV: v(1) }, 3)).toBe("min");
    expect(throttleTrim("px4", "rover", { RC3_REV: v(-1) }, 3)).toBe("max");
  });

  it("leaves channels with min 0 untouched", () => {
    const out = setTrims(ranges, [1600, 1400, 1234], 1);
    expect(out[2]).toEqual({ min: 0, max: 0, trim: 0 });
  });
});

describe("rcResults", () => {
  it("returns 1-based channel numbers with their range", () => {
    expect(rcResults([{ min: 1000, max: 2000, trim: 1500 }])).toEqual([
      { ch: 1, min: 1000, max: 2000, trim: 1500 },
    ]);
  });

  it("drops channels with less than 200 travel", () => {
    expect(rcResults([{ min: 1400, max: 1599, trim: 1500 }])).toEqual([]);
    expect(rcResults([{ min: 1400, max: 1600, trim: 1500 }])).toHaveLength(1);
  });

  it("drops channels outside 800..2200", () => {
    expect(rcResults([{ min: 700, max: 1500, trim: 1000 }])).toEqual([]);
    expect(rcResults([{ min: 1500, max: 2300, trim: 1800 }])).toEqual([]);
    expect(rcResults([{ min: 800, max: 2200, trim: 1500 }])).toHaveLength(1);
  });

  it("drops unused channels and keeps the channel numbers of the rest", () => {
    const out = rcResults([
      { min: 0, max: 0, trim: 0 },
      { min: 1000, max: 2000, trim: 1500 },
      { min: 0, max: 0, trim: 0 },
    ]);
    expect(out.map((r) => r.ch)).toEqual([2]);
  });
});

describe("px4RadioIgnored", () => {
  const v = (value: number) => ({ value });
  it("says why PX4 ignores the radio", () => {
    expect(px4RadioIgnored({ RC_CHAN_CNT: v(0), RC_MAP_ROLL: v(1) })).toBe("notCalibrated");
    expect(px4RadioIgnored({ RC_MAP_ROLL: v(1) })).toBe("notCalibrated");
    expect(px4RadioIgnored({ RC_CHAN_CNT: v(8), RC_MAP_ROLL: v(0), RC_MAP_PITCH: v(0), RC_MAP_THROTTLE: v(0), RC_MAP_YAW: v(0) })).toBe("noSticks");
    expect(px4RadioIgnored({ RC_CHAN_CNT: v(8), RC_MAP_THROTTLE: v(3) })).toBeNull();
  });
});

describe("fitnessGrade", () => {
  it("grades up to 8 as good", () => {
    expect(fitnessGrade(0)).toBe("good");
    expect(fitnessGrade(8)).toBe("good");
  });
  it("grades 9..16 as ok", () => {
    expect(fitnessGrade(9)).toBe("ok");
    expect(fitnessGrade(16)).toBe("ok");
  });
  it("grades above 16 as poor", () => {
    expect(fitnessGrade(17)).toBe("poor");
  });
});

describe("maskBits", () => {
  it("counts set bits across the mask", () => {
    expect(maskBits([0xff, 1, 0, 0, 0, 0, 0, 0, 0, 0])).toBe(9);
  });
  it("is 0 for an empty mask", () => {
    expect(maskBits([0, 0, 0, 0, 0, 0, 0, 0, 0, 0])).toBe(0);
  });
  it("counts all 80 sectors of a full mask", () => {
    expect(maskBits(new Array(10).fill(0xff))).toBe(80);
  });
});

describe("poseMatches", () => {
  const rad = (deg: number) => (deg * Math.PI) / 180;

  it("level matches roll 0, pitch 0", () => {
    expect(poseMatches("level", 0, 0)).toBe(true);
  });
  it("level does not match a 0.8 rad roll", () => {
    expect(poseMatches("level", 0.8, 0)).toBe(false);
  });
  it("right matches roll +90", () => {
    expect(poseMatches("right", Math.PI / 2, 0)).toBe(true);
  });
  it("left does not match roll +90", () => {
    expect(poseMatches("left", Math.PI / 2, 0)).toBe(false);
  });
  it("noseDown matches pitch -90", () => {
    expect(poseMatches("noseDown", 0, -Math.PI / 2)).toBe(true);
  });
  it("back matches roll 180 and roll -180", () => {
    expect(poseMatches("back", Math.PI, 0)).toBe(true);
    expect(poseMatches("back", -Math.PI, 0)).toBe(true);
  });
  it("tolerates up to 25 degrees of error", () => {
    expect(poseMatches("right", rad(110), 0)).toBe(true);
    expect(poseMatches("right", rad(120), 0)).toBe(false);
  });
});

describe("frameLayout", () => {
  it("returns 4 motors for quad X, with test order 1 at the front-right (45 deg)", () => {
    const layout = frameLayout(1, 1);
    expect(layout).not.toBeNull();
    expect(layout!).toHaveLength(4);
    expect(layout!.map((m) => m.test).sort()).toEqual([1, 2, 3, 4]);
    const first = layout!.find((m) => m.test === 1);
    expect(first?.angle).toBe(45);
  });

  it("Betaflight X: motor A (front right) is output 2", () => {
    const layout = frameLayout(1, 12)!;
    expect(layout.find((m) => m.test === 1)).toMatchObject({ out: 2, angle: 45, cw: false });
    expect(layout.find((m) => m.out === 1)).toMatchObject({ test: 2, angle: 135, cw: true });
  });

  it("returns null for an unknown layout", () => {
    expect(frameLayout(9, 9)).toBeNull();
  });

  it("has test orders forming a permutation and balanced cw/ccw for every known layout", () => {
    const keys: [number, number][] = [
      [1, 0],
      [1, 1],
      [1, 2],
      [1, 3],
      [1, 6],
      [1, 12],
      [1, 13],
      [1, 14],
      [1, 18],
      [2, 0],
      [2, 1],
      [3, 0],
      [3, 1],
    ];
    for (const [cls, type] of keys) {
      const layout = frameLayout(cls, type);
      expect(layout, `${cls}:${type}`).not.toBeNull();
      const n = layout!.length;
      const tests = layout!.map((m) => m.test).sort((a, b) => a - b);
      expect(tests, `${cls}:${type} test orders`).toEqual(Array.from({ length: n }, (_, i) => i + 1));
      const cw = layout!.filter((m) => m.cw).length;
      expect(cw, `${cls}:${type} cw count`).toBe(n - cw);
    }
  });
});

describe("stacked and odd frames", () => {
  it("have every motor once, with as many as the frame class has", () => {
    for (const cls of [1, 2, 3, 4, 5, 12, 14])
      for (let type = 0; type < 20; type++) {
        const l = frameLayout(cls, type);
        if (!l) continue;
        const all = Array.from({ length: motorCount(cls) }, (_, i) => i + 1);
        expect(l.map((m) => m.out).sort((a, b) => a - b), `${cls}:${type}`).toEqual(all);
        expect(l.map((m) => m.test).sort((a, b) => a - b), `${cls}:${type}`).toEqual(all);
      }
  });
  it("tell the upper motor of a pair from the lower", () => {
    for (const cls of [4, 5, 12]) {
      const l = frameLayout(cls, 1)!;
      const n = motorCount(cls) / 2;
      expect(l.filter((m) => motorPair(l, m) === "upper")).toHaveLength(n);
      expect(l.filter((m) => motorPair(l, m) === "lower")).toHaveLength(n);
    }
    const quad = frameLayout(1, 1)!;
    expect(quad.map((m) => motorPair(quad, m))).toEqual([null, null, null, null]);
  });
  it("leave the tail servo out of a tricopter's motors, and its directions open", () => {
    expect(frameLayout(7, 1)!.map((m) => [m.out, m.test, m.cw])).toEqual([[1, 1, null], [2, 4, null], [4, 2, null]]);
  });
});

describe("frames that aren't a multicopter's usual ones", () => {
  it("have ArduPilot's class numbers and every one of its tests", () => {
    // 8 single, 9 coax, 10 bicopter or tailsitter.
    expect([8, 9, 10].map(motorCount)).toEqual([1, 2, 2]);
    expect([8, 9, 10].map(motorTestCount)).toEqual([6, 6, 4]);
    expect(motorTestCount(2)).toBe(6);
  });
  it("turn a pitch-reversed tricopter around", () => {
    // Test 1 is the front motor on output 4, 3 back right on 1, 4 back left on 2.
    expect(frameLayout(7, 6)!.map((m) => [m.test, m.out, m.angle])).toEqual([[3, 1, 120], [4, 2, -120], [1, 4, 0]]);
  });
});

describe("turnedBy", () => {
  it("leaves out the motors a stopped sequence didn't reach", () => {
    const all = motorTestSteps(1, 2, 4);
    expect(turnedBy(all, 0)).toEqual([1]);
    expect(turnedBy(all, 3500)).toEqual([1, 2]);
    expect(turnedBy(all, 11000)).toEqual([1, 2, 3, 4]);
    expect(turnedBy(motorTestSteps(3, 2), 0)).toEqual([3]);
  });
});

describe("motorTestSteps", () => {
  it("follows ArduPilot: one motor after the other with half a test between", () => {
    expect(motorTestSteps(3, 2)).toEqual([
      { at: 0, motor: 3 },
      { at: 2000, motor: null },
    ]);
    const all = motorTestSteps(1, 2, 4);
    expect(all.filter((s) => s.motor).map((s) => [s.motor, s.at])).toEqual([
      [1, 0],
      [2, 3000],
      [3, 6000],
      [4, 9000],
    ]);
    // 11 s in all, as measured in SITL, not 4 × 2 s.
    expect(all[all.length - 1]).toEqual({ at: 11000, motor: null });
  });
});

describe("motorCount", () => {
  it("returns 6 for frame class 2", () => {
    expect(motorCount(2)).toBe(6);
  });
});

describe("motorLetter", () => {
  it("maps test order 1 to A", () => {
    expect(motorLetter(1)).toBe("A");
  });
});

describe("compass-motor calibration state", () => {
  const st = (pct: number) => ({ throttle_pct: 40, current: 12, interference_pct: pct, compensation: [1, 2, 3] as [number, number, number] });

  it("keeps the latest status and the peak interference while running", () => {
    let m = { ...MOT_IDLE, running: true };
    m = motOnStatus(m, st(20));
    m = motOnStatus(m, st(35));
    m = motOnStatus(m, st(10));
    expect(m.status?.interference_pct).toBe(10);
    expect(m.peak).toBe(35);
    expect(motOnStatus(MOT_IDLE, st(50))).toBe(MOT_IDLE);
  });

  it("ends on the vehicle's last status text, also after Cancel", () => {
    const running = motOnStatus({ ...MOT_IDLE, running: true }, st(20));
    expect(motOnText(running, "Calibration successful")).toMatchObject({ running: false, result: "ok" });
    expect(motOnText({ ...running, running: false }, "Failed")).toMatchObject({ result: "failed" });
    expect(motOnText(running, "Current")).toBe(running);
    expect(motOnText(MOT_IDLE, "Failed")).toBe(MOT_IDLE);
  });
});

describe("pose pictures", () => {
  // Body axes as the picture uses them: x right, y toward the tail, z up.
  const NOSE: [number, number, number] = [0, -1, 0];
  const TOP: [number, number, number] = [0, 0, 1];
  const RIGHT: [number, number, number] = [1, 0, 0];
  const up = (v: [number, number, number]) => Math.round(v[2]);

  it("points the nose into the ground for nose down and up for nose up", () => {
    expect(up(poseRotate("noseDown", NOSE))).toBe(-1);
    expect(up(poseRotate("noseUp", NOSE))).toBe(1);
  });
  it("puts the named side on the ground", () => {
    expect(up(poseRotate("left", RIGHT))).toBe(1);
    expect(up(poseRotate("right", RIGHT))).toBe(-1);
    expect(up(poseRotate("level", TOP))).toBe(1);
    expect(up(poseRotate("back", TOP))).toBe(-1);
  });
  it("stands every edge pose on the ground and lays the flat ones down", () => {
    for (const p of ACCEL_POSES) expect(POSE_UPRIGHT[p]).toBe(up(poseRotate(p, TOP)) === 0);
  });
});

describe("calAfterSwitch", () => {
  const mag = { running: false, progress: {}, reports: {}, autosave: true };
  it("clears the last drone's finished result", () => {
    const next = calAfterSwitch({ accel: { status: "failed", pos: 0, confirmed: 0 }, mag, mot: { ...MOT_IDLE, result: "good" as never } });
    expect(next.accel.status).toBe("idle");
    expect(next.mot).toEqual(MOT_IDLE);
  });
  const report = (autosaved: boolean) => ({ compass_id: 0, status: 4, fitness: 5, offsets: [0, 0, 0] as [number, number, number], diag: [1, 1, 1] as [number, number, number], offdiag: [0, 0, 0] as [number, number, number], autosaved });
  const idle = { status: "idle" as const, pos: 0, confirmed: 0 };
  it("clears a finished, saved compass result", () => {
    const next = calAfterSwitch({ accel: idle, mag: { ...mag, progress: { 0: {} as never }, reports: { 0: report(true) } }, mot: MOT_IDLE });
    expect(next.mag.reports).toEqual({});
    expect(next.mag.progress).toEqual({});
  });
  it("keeps a running compass calibration and results waiting for Accept", () => {
    const running = { ...mag, running: true, progress: { 0: {} as never } };
    expect(calAfterSwitch({ accel: idle, mag: running, mot: MOT_IDLE }).mag).toBe(running);
    const waiting = { ...mag, autosave: false, progress: { 0: {} as never }, reports: { 0: report(false) } };
    expect(calAfterSwitch({ accel: idle, mag: waiting, mot: MOT_IDLE }).mag).toBe(waiting);
  });
  it("keeps a calibration that is still running", () => {
    const accel = { status: "running" as const, pos: 3, confirmed: 2 };
    expect(calAfterSwitch({ accel, mag, mot: MOT_IDLE }).accel).toBe(accel);
  });
});

describe("calibrating again", () => {
  // ArduPilot repeats a finished calibration's result until the next one starts.
  const fresh = { running: true, progress: {}, reports: {}, autosave: true };
  const progress = (compass_id: number, pct = 10, attempt = 1) => ({ compass_id, pct, status: 2, attempt, mask: [], direction: [0, 0, 0] as [number, number, number] });
  const report = (compass_id: number, status = 4) => ({ compass_id, status, fitness: 5, offsets: [1, 2, 3] as [number, number, number], diag: [1, 1, 1] as [number, number, number], offdiag: [0, 0, 0] as [number, number, number], autosaved: true });

  it("counts a start without an answer as started when progress came", () => {
    const timeout = { code: "timeout", detail: "calibration", message: "" };
    const going = { running: true, autosave: true, reports: {}, progress: { 0: { compass_id: 0 } as never } };
    expect(magStartedAnyway(timeout, going)).toBe(true);
    expect(magStartedAnyway(timeout, { ...going, progress: {} })).toBe(false);
    // Cancelled meanwhile.
    expect(magStartedAnyway(timeout, { ...going, running: false })).toBe(false);
    expect(magStartedAnyway({ code: "rejected", detail: "x", message: "" }, going)).toBe(false);
  });

  it("ignores the last compass result until this calibration makes progress", () => {
    let m = magOnReport(fresh, report(0));
    expect(m).toBe(fresh);
    m = magOnProgress(m, progress(0));
    m = magOnProgress(m, progress(1));
    expect(m.running).toBe(true);
    m = magOnReport(m, report(0));
    expect(m.running).toBe(true);
    m = magOnReport(m, report(1));
    expect(m.running).toBe(false);
    expect(Object.keys(m.reports)).toEqual(["0", "1"]);
  });
  it("drops a compass's failed attempt when it tries again", () => {
    let m = magOnProgress(magOnProgress(fresh, progress(0)), progress(1));
    m = magOnReport(m, report(0, 5));
    m = magOnProgress(m, progress(0, 2, 2));
    expect(m.reports).toEqual({});
    expect(m.progress[0].attempt).toBe(2);
    expect(m.running).toBe(true);
  });
  it("takes no progress after the calibration ended", () => {
    const done = { ...fresh, running: false };
    expect(magOnProgress(done, progress(0))).toBe(done);
  });
  it("ignores the last accelerometer result until the vehicle asks for a position", () => {
    const starting = { status: "starting" as const, pos: 0, confirmed: 0 };
    expect(accelOnPos(starting, ACCEL_SUCCESS)).toBe(starting);
    expect(accelOnPos(starting, ACCEL_FAILED)).toBe(starting);
    const running = accelOnPos(starting, 1);
    expect(running).toMatchObject({ status: "running", pos: 1 });
    expect(accelOnPos(running, ACCEL_SUCCESS).status).toBe("done");
    expect(accelOnPos(running, ACCEL_FAILED).status).toBe("failed");
  });
});

describe("fixedYawDeg", () => {
  it("reads a heading in 0..359", () => {
    expect(fixedYawDeg("0")).toBe(0);
    expect(fixedYawDeg(" 90 ")).toBe(90);
    expect(fixedYawDeg("359,5")).toBe(359.5);
  });
  it("refuses an empty field instead of sending north", () => {
    expect(fixedYawDeg("")).toBeNull();
    expect(fixedYawDeg("  ")).toBeNull();
  });
  it("refuses out of range and junk", () => {
    expect(fixedYawDeg("360")).toBeNull();
    expect(fixedYawDeg("-1")).toBeNull();
    expect(fixedYawDeg("abc")).toBeNull();
  });
});
