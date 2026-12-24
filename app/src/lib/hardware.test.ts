import { describe, expect, it } from "vitest";
import mp from "./mpBattery.fixture.json";
import {
  AIRSPEED_TYPES,
  acflyCurveError,
  acflyPercent,
  BATT_BOARDS,
  BATT_SENSORS,
  battInUse,
  battInstances,
  barPct,
  battPrefix,
  matchBoard,
  matchSensor,
  px4BatInstances,
  sensorWrites,
  splitWrites,
  zeroOffset,
  channelWith,
  compassMotOutcome,
  fitFlow,
  flowScaler,
  hardwarePageApplies,
  interferenceGrade,
  MOUNT_TYPES,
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
    expect(battPrefix(9)).toBe("BATT9");
    // AP_BattMonitor.cpp: "A_" … "G_" for instances 10-16.
    expect(battPrefix(10)).toBe("BATTA");
    expect(battPrefix(16)).toBe("BATTG");
  });
  it("finds every monitor the firmware has, and the ones in use", () => {
    const p = P({ BATT_MONITOR: 4, BATT2_MONITOR: 0, BATT3_MONITOR: 8, BATTA_MONITOR: 21, BATTG_MONITOR: 0 });
    expect(battInstances(p)).toEqual([1, 2, 3, 10, 16]);
    expect(battInUse(p)).toEqual([1, 3, 10]);
    expect(battInUse(P({ BATT_MONITOR: 0 }))).toEqual([1]);
    expect(px4BatInstances(P({ BAT1_SOURCE: 0, BAT2_SOURCE: -1 }))).toEqual([1, 2]);
  });
  it("zeroes the current offset from a no-load reading", () => {
    // current = (pin V − offset) × A/V: reading 0.5 A at 20 A/V → offset +0.025 V.
    expect(zeroOffset(0, 20, 0.5)).toEqual({ ok: true, value: 0.025 });
    expect(zeroOffset(0.1, 20, -1)).toEqual({ ok: true, value: 0.05 });
    expect(zeroOffset(0, 20, 30)).toEqual({ ok: false, why: "tooFar" });
    // The limit is on the correction: SmartAP's 0.63 V baseline can still be trimmed.
    expect(zeroOffset(0.63, 37.23, 0.5)).toEqual({ ok: true, value: +(0.63 + 0.5 / 37.23).toPrecision(6) });
    expect(zeroOffset(0, 0, 1)).toEqual({ ok: false, why: "badInput" });
  });
});

/** Mission Planner's sensor and HW Ver tables, as facts read from its source (mpBattery.fixture.json). */
describe("battery presets match Mission Planner exactly", () => {
  it("has every MP sensor with MP's divider and amps per volt", () => {
    for (const m of mp.sensors) {
      if (m.index === 0) continue; // Other = Custom
      const s = BATT_SENSORS.find((x) => x.mpIndex === m.index);
      expect(s, m.label).toBeDefined();
      expect([s!.voltMult, s!.ampPerVolt], m.label).toEqual([m.voltMult, m.ampPerVolt]);
      expect(s!.monitor).toBe(4);
      // MP's own name first, so people find it under the name they know.
      expect(s!.name.startsWith(m.label), s!.name).toBe(true);
      // A vehicle set to these numbers shows as this sensor (AttoPilot 90A and
      // 180A share a divider, so voltage alone can't tell them apart).
      expect(matchSensor(m.voltMult, m.ampPerVolt)?.mpIndex, m.label).toBe(m.index);
    }
    expect(BATT_SENSORS.filter((s) => s.mpIndex !== undefined).length).toBe(mp.sensors.length - 1);
  });

  it("works out the AttoPilot and 3DR numbers the way MP does", () => {
    // MP: float top = max × mV-per-unit / 1000; value = max / top, written as
    // .NET Framework float.ToString() = 7 significant digits.
    const f = Math.fround;
    const r = (max: number, mvPer: number) => Number(f(f(max) / f(f(f(max) * f(mvPer)) / 1000)).toPrecision(7));
    const withSpec = mp.sensors.filter((m) => m.spec);
    expect(withSpec.length).toBe(4);
    for (const m of withSpec) {
      expect(r(m.spec!.maxVolt, m.spec!.mvPerVolt), m.label).toBe(m.voltMult);
      expect(r(m.spec!.maxAmps, m.spec!.mvPerAmp), m.label).toBe(m.ampPerVolt);
      expect(BATT_SENSORS.find((s) => s.mpIndex === m.index)!.mpFormula).toEqual(m.spec);
    }
  });

  it("sets the pins MP sets for each HW version", () => {
    expect(BATT_BOARDS.length).toBe(mp.boards.length);
    for (const m of mp.boards) {
      const b = BATT_BOARDS.find((x) => x.mpIndex === m.index)!;
      expect(b, m.label).toBeDefined();
      expect([b.voltPin, b.currPin], m.label).toEqual([m.voltPin, m.currPin]);
      expect(b.name.replace(/ \/ /g, "/")).toBe(m.label);
    }
  });

  it("newer modules use the ArduPilot wiki's numbers", () => {
    // common-smartap-pdb.rst: 18.4615 / 37.2300 / 0.63.
    const smart = BATT_SENSORS.find((s) => s.id === "smartap")!;
    expect([smart.voltMult, smart.ampPerVolt, smart.ampOffset]).toEqual([18.4615, 37.23, 0.63]);
    // common-ark-power-modules.rst: INA2XX, shunt 0.0001.
    expect(sensorWrites(BATT_SENSORS.find((s) => s.id === "arkpab")!, "BATT2")).toEqual([
      ["BATT2_MONITOR", 21],
      ["BATT2_SHUNT", 0.0001],
    ]);
    // common-can-pmu.rst: DroneCAN = 8.
    expect(BATT_SENSORS.find((s) => s.id === "dronecan")!.monitor).toBe(8);
  });

  it("writes a preset to the right monitor, voltage only when asked", () => {
    const holy = BATT_SENSORS.find((s) => s.mpIndex === 9)!;
    expect(sensorWrites(holy, "BATTC")).toEqual([
      ["BATTC_MONITOR", 4],
      ["BATTC_VOLT_MULT", 18.182],
      ["BATTC_AMP_PERVLT", 36.364],
      // No maker offset: back to 0, so a previous SmartAP 0.63 V doesn't stay.
      ["BATTC_AMP_OFFSET", 0],
    ]);
    // A monitor that was off has no scale parameters until it reboots.
    const { now, later } = splitWrites(sensorWrites(holy, "BATT2"), (n) => n === "BATT2_MONITOR");
    expect(now).toEqual([["BATT2_MONITOR", 4]]);
    expect(later.map(([n]) => n)).toEqual(["BATT2_VOLT_MULT", "BATT2_AMP_PERVLT", "BATT2_AMP_OFFSET"]);
    expect(sensorWrites(holy, "BATT", true)).toEqual([
      ["BATT_MONITOR", 3],
      ["BATT_VOLT_MULT", 18.182],
    ]);
  });

  it("recognises a preset after the float32 round trip", () => {
    expect(matchSensor(Math.fround(15.70105), Math.fround(54.64481))?.id).toBe("atto180");
    expect(matchSensor(Math.fround(15.70105), undefined)?.id).toBe("atto90");
    expect(matchSensor(10.2, 18.0018)).toBeUndefined();
    expect(matchBoard(14, 15)?.name).toBe("Cube Orange");
    expect(matchBoard(10, 11)?.mpIndex).toBe(5);
  });
});

describe("ACFLY charge curve", () => {
  // ctrl_Main.cpp defaults: 11.6 V, −1.0 … +0.6.
  const pts = [-1.0, -0.6, -0.4, -0.2, 0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6];
  it("matches the firmware's percentage", () => {
    expect(acflyPercent(12.3, 11.6, pts)).toBe(100);
    expect(acflyPercent(10.5, 11.6, pts)).toBe(0);
    expect(acflyPercent(11.6, 11.6, pts)).toBeCloseTo(40, 6);
    expect(acflyPercent(11.65, 11.6, pts)).toBeCloseTo(45, 6);
    expect(acflyPercent(10.8, 11.6, pts)).toBeCloseTo(5, 6);
  });
  it("flags a curve that doesn't rise", () => {
    expect(acflyCurveError(pts)).toBeNull();
    expect(acflyCurveError([0, 0.1, 0.1])).toBe(2);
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

describe("sensor and gimbal types", () => {
  // @Values of AP_Airspeed_Params.cpp and AP_Mount_Params.cpp in ArduPilot 4.7.3.
  const numbers = (types: [number, string][]) => types.map(([v]) => v);
  const upTo = (n: number) => Array.from({ length: n + 1 }, (_, v) => v);

  it("lists every type ArduPilot 4.7 has", () => {
    expect(numbers(AIRSPEED_TYPES)).toEqual([...upTo(19), 100]);
    expect(numbers(MOUNT_TYPES)).toEqual(upTo(14));
  });
});
