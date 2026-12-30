import { describe, expect, it } from "vitest";
import { afterHover, calculate, changed, DEFAULT_INPUTS, hoverLearned, hoverWait, inputErrors, LIMITS, suggest, tunePrefix, type TuneInputs } from "./initialTune";
import { defFor, planWrites } from "./tuning";

const p = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));
const inputs = (o: Partial<TuneInputs> = {}): TuneInputs => ({ ...DEFAULT_INPUTS, ...o });

// A Copter 4.6 parameter set with the values the calculator touches.
const COPTER = p({
  ATC_RAT_RLL_P: 0.135,
  INS_GYRO_FILTER: 20,
  INS_ACCEL_FILTER: 20,
  ATC_RAT_RLL_FLTT: 20,
  ATC_RAT_RLL_FLTD: 20,
  ATC_RAT_RLL_FLTE: 0,
  ATC_RAT_PIT_FLTT: 20,
  ATC_RAT_PIT_FLTD: 20,
  ATC_RAT_PIT_FLTE: 0,
  ATC_RAT_YAW_FLTT: 20,
  ATC_RAT_YAW_FLTD: 0,
  ATC_RAT_YAW_FLTE: 2.5,
  ATC_ACCEL_R_MAX: 110000,
  ATC_ACCEL_P_MAX: 110000,
  ATC_ACCEL_Y_MAX: 27000,
  ACRO_YAW_P: 4.5,
  ATC_THR_MIX_MAN: 0.1,
  MOT_THST_EXPO: 0.65,
  MOT_THST_HOVER: 0.35,
  MOT_PWM_MIN: 1000,
  MOT_PWM_MAX: 2000,
  MOT_BAT_VOLT_MAX: 0,
  MOT_BAT_VOLT_MIN: 0,
  BATT_ARM_VOLT: 0,
  BATT_LOW_VOLT: 10.5,
  BATT_CRT_VOLT: 0,
  BATT_FS_LOW_ACT: 0,
  BATT_FS_CRT_ACT: 0,
  FENCE_ENABLE: 0,
  FENCE_TYPE: 7,
  FENCE_ACTION: 1,
  FENCE_ALT_MAX: 100,
  FENCE_RADIUS: 300,
  PSC_ACCZ_P: 0.5,
  PSC_ACCZ_I: 1,
});

describe("initial tune formulas", () => {
  it("match the tuning guide's table for 5, 10, 20 and 30 inch props", () => {
    // Guide: gyro filter 80 / 40 / 20 Hz, expo 0.55 / 0.65 / 0.75 (rounded guidance).
    const at = (prop: number) => calculate(inputs({ prop }));
    expect(at(5).gyroFilter).toBe(75);
    expect(at(10).gyroFilter).toBe(42);
    expect(at(20).gyroFilter).toBe(23);
    expect(at(30).gyroFilter).toBe(20); // floor
    expect(at(60).gyroFilter).toBe(20);
    // Guide: roll/pitch accel 1100 / 500 / 200 °/s² for 10 / 20 / 30 inch.
    expect(at(10).accelRp).toBe(116700);
    expect(at(20).accelRp).toBe(50500);
    expect(at(30).accelRp).toBe(21800);
    expect(at(60).accelRp).toBe(10000); // floor
    // Guide: yaw accel 200 / 100 / 90 °/s² for 10 / 20 / 30 inch.
    expect(at(10).accelYaw).toBe(27000);
    expect(at(20).accelYaw).toBe(18000);
    expect(at(30).accelYaw).toBe(9000);
    expect(at(40).accelYaw).toBe(8000); // floor
    expect(at(5).thrustExpo).toBe(0.49);
    expect(at(10).thrustExpo).toBe(0.6);
    expect(at(20).thrustExpo).toBe(0.71);
    expect(at(1000).thrustExpo).toBe(0.8); // ceiling
  });

  it("derives the rate filters and acro yaw from them", () => {
    const v = calculate(inputs({ prop: 9 }));
    expect(v.gyroFilter).toBe(46);
    expect(v.rateFltRp).toBe(23);
    expect(v.rateFltYaw).toBe(23);
    expect(v.accelYaw).toBe(27900);
    expect(v.acroYawP).toBe(3.1);
    // Gyro filter 20 → rate filters stay at 10 Hz.
    expect(calculate(inputs({ prop: 40 })).rateFltRp).toBe(10);
  });

  it("scales the battery values with the cell count", () => {
    const v = calculate(inputs({ cells: 4, cellMax: 4.2, cellMin: 3.3 }));
    expect(v.batVoltMax).toBe(16.8);
    expect(v.batVoltMin).toBe(13.2);
    expect(v.battLow).toBe(14.4);
    expect(v.battCrit).toBe(14);
    expect(v.battArm).toBe(14.7);
    const li = calculate(inputs({ cells: 6, cellMax: 4.1, cellMin: 2.8 }));
    expect(li.batVoltMax).toBe(24.6);
    expect(li.batVoltMin).toBe(16.8);
    expect(li.battArm).toBe(19.1);
  });

  it("uses a linear thrust curve for Flame ESCs", () => {
    expect(calculate(inputs({ prop: 15, flameEsc: true })).thrustExpo).toBe(0.2);
  });

  it("refuses inputs it can't work with", () => {
    expect(inputErrors(DEFAULT_INPUTS)).toEqual([]);
    expect(inputErrors(inputs({ prop: 0 }))).toEqual(["prop"]);
    expect(inputErrors(inputs({ prop: NaN }))).toEqual(["prop"]);
    expect(inputErrors(inputs({ cells: 3.5 }))).toEqual(["cells"]);
    expect(inputErrors(inputs({ cells: 0 }))).toEqual(["cells"]);
    expect(inputErrors(inputs({ cellMax: 3.6, cellMin: 3.7 }))).toEqual(["cellOrder"]);
    expect(inputErrors(inputs({ cellMax: 5 }))).toEqual(["cellMax"]);
    // 4S at 3.5/3.4 V: arming at 15.1 V would be above a full 14 V pack.
    expect(inputErrors(inputs({ cellMax: 3.5, cellMin: 3.4 }))).toEqual(["cellGap"]);
    expect(inputErrors(inputs({ prop: 1 }))).toEqual(["prop"]);
  });
});

describe("initial tune suggestions", () => {
  it("covers every Copter value in order, with the vehicle's value next to it", () => {
    const list = suggest(inputs({ prop: 10 }), COPTER, "ardupilot");
    expect(list.map((s) => s.name)).toEqual([
      "INS_GYRO_FILTER",
      "INS_ACCEL_FILTER",
      "ATC_RAT_RLL_FLTT",
      "ATC_RAT_RLL_FLTD",
      "ATC_RAT_RLL_FLTE",
      "ATC_RAT_PIT_FLTT",
      "ATC_RAT_PIT_FLTD",
      "ATC_RAT_PIT_FLTE",
      "ATC_RAT_YAW_FLTT",
      "ATC_RAT_YAW_FLTD",
      "ATC_RAT_YAW_FLTE",
      "ATC_ACCEL_R_MAX",
      "ATC_ACCEL_P_MAX",
      "ATC_ACCEL_Y_MAX",
      "ACRO_YAW_P",
      "ATC_THR_MIX_MAN",
      "MOT_THST_EXPO",
      "MOT_THST_HOVER",
      "MOT_BAT_VOLT_MAX",
      "MOT_BAT_VOLT_MIN",
      "BATT_ARM_VOLT",
      "BATT_LOW_VOLT",
      "BATT_CRT_VOLT",
      "BATT_FS_LOW_ACT",
      "BATT_FS_CRT_ACT",
      "FENCE_ENABLE",
      "FENCE_TYPE",
      "FENCE_ACTION",
      "FENCE_ALT_MAX",
      "FENCE_RADIUS",
    ]);
    const gyro = list.find((s) => s.name === "INS_GYRO_FILTER")!;
    expect(gyro).toMatchObject({ value: 42, current: 20, group: "filters" });
    // PWM range only for Flame ESCs; safety values only when asked.
    expect(list.some((s) => s.name === "MOT_PWM_MIN")).toBe(false);
    const flame = suggest(inputs({ flameEsc: true, safety: false }), COPTER, "ardupilot");
    expect(flame.find((s) => s.name === "MOT_PWM_MIN")?.value).toBe(1100);
    expect(flame.find((s) => s.name === "MOT_PWM_MAX")?.value).toBe(1940);
    expect(flame.some((s) => s.group === "safety")).toBe(false);
  });

  it("asks a 4.7 vehicle by the old names in the old units", () => {
    const v47 = { ...COPTER };
    for (const ax of ["R", "P", "Y"]) {
      v47[`ATC_ACC_${ax}_MAX`] = { value: (v47[`ATC_ACCEL_${ax}_MAX`]!.value as number) / 100 };
      delete v47[`ATC_ACCEL_${ax}_MAX`];
    }
    const list = suggest(inputs({ prop: 10 }), v47, "ardupilot");
    const pitch = list.find((s) => s.name === "ATC_ACCEL_P_MAX")!;
    expect(pitch).toMatchObject({ value: 116700, current: 110000 });
  });

  it("uses ACRO_Y_RATE on Copter 4.5 and later", () => {
    const v: Record<string, { value: number } | undefined> = { ...COPTER, ACRO_Y_RATE: { value: 202.5 } };
    delete v.ACRO_YAW_P;
    const s = suggest(inputs({ prop: 9 }), v, "ardupilot").find((x) => x.name === "ACRO_Y_RATE")!;
    expect(s.value).toBe(139.5);
  });

  it("uses one filter per axis on 3.x", () => {
    const v = p({ ATC_RAT_RLL_P: 0.1, MOT_THST_EXPO: 0.65, ATC_RAT_RLL_FILT: 20, ATC_RAT_PIT_FILT: 20, ATC_RAT_YAW_FILT: 5 });
    expect(suggest(inputs({ prop: 10 }), v, "ardupilot").map((s) => [s.name, s.value])).toEqual([
      ["ATC_RAT_RLL_FILT", 21],
      ["ATC_RAT_PIT_FILT", 21],
      ["ATC_RAT_YAW_FILT", 2],
      ["MOT_THST_EXPO", 0.6],
    ]);
  });

  it("tunes a QuadPlane's lift motors, without Copter's fence and failsafe values", () => {
    const qp = p({
      Q_A_RAT_RLL_P: 0.25,
      Q_A_RAT_RLL_FLTD: 10,
      Q_A_RAT_RLL_FLTT: 10,
      Q_A_ACCEL_R_MAX: 110000,
      Q_M_THST_EXPO: 0.65,
      Q_M_BAT_VOLT_MAX: 0,
      RLL_RATE_P: 0.08,
      BATT_FS_LOW_ACT: 0,
      FENCE_ENABLE: 0,
      INS_GYRO_FILTER: 20,
    });
    expect(tunePrefix(qp, "ardupilot")?.atc).toBe("Q_A");
    const names = suggest(inputs({ prop: 15 }), qp, "ardupilot").map((s) => s.name);
    expect(names).toEqual(["INS_GYRO_FILTER", "Q_A_RAT_RLL_FLTT", "Q_A_RAT_RLL_FLTD", "Q_A_ACCEL_R_MAX", "Q_M_THST_EXPO", "Q_M_BAT_VOLT_MAX"]);
  });

  it("has nothing for PX4, helicopters, planes and rovers", () => {
    expect(suggest(DEFAULT_INPUTS, COPTER, "px4")).toEqual([]);
    expect(suggest(DEFAULT_INPUTS, { ...COPTER, H_RSC_MODE: { value: 1 } }, "ardupilot")).toEqual([]);
    expect(suggest(DEFAULT_INPUTS, p({ RLL_RATE_P: 0.08 }), "ardupilot")).toEqual([]);
    expect(suggest(DEFAULT_INPUTS, p({ ATC_STR_RAT_P: 0.2 }), "ardupilot")).toEqual([]);
  });

  it("lists only what would change, and every suggestion passes the write review", () => {
    const list = suggest(inputs({ prop: 10 }), COPTER, "ardupilot");
    const c = changed(list).map((s) => s.name);
    expect(c).not.toContain("ATC_THR_MIX_MAN");
    expect(c).not.toContain("FENCE_TYPE");
    expect(c).toContain("INS_GYRO_FILTER");
    const pending = Object.fromEntries(changed(list).map((s) => [s.name, s.value]));
    const writes = planWrites(pending, (n) => defFor(n), COPTER, "ardupilot");
    expect(writes.map((w) => w.name).sort()).toEqual(c.sort());
    expect(writes.some((w) => w.flags.includes("hard"))).toBe(false);
    // Accelerations are judged in °/s², not the stored cdeg/s².
    const acc = writes.find((w) => w.name === "ATC_ACCEL_P_MAX")!;
    expect(acc.flags).toEqual([]);
  });

  it("passes the review for small and large frames too", () => {
    for (const prop of [3, 5, 7, 13, 18, 24, 32]) {
      for (const flameEsc of [false, true]) {
        const list = changed(suggest(inputs({ prop, cells: 12, flameEsc }), COPTER, "ardupilot"));
        const writes = planWrites(Object.fromEntries(list.map((s) => [s.name, s.value])), (n) => defFor(n), COPTER, "ardupilot");
        expect(writes.length, `prop ${prop}`).toBe(list.length);
        expect(writes.filter((w) => w.flags.includes("hard")), `prop ${prop}`).toEqual([]);
      }
    }
  });
});

describe("input limits", () => {
  it("every accepted corner recipe passes the write review", () => {
    const corners: Partial<TuneInputs>[] = [];
    for (const prop of LIMITS.prop)
      for (const cells of LIMITS.cells)
        for (const [cellMax, cellMin] of [
          [LIMITS.cellMax[1], LIMITS.cellMin[0]],
          [LIMITS.cellMax[1], LIMITS.cellMin[1]],
          [LIMITS.cellMax[0], LIMITS.cellMin[0]],
        ])
          corners.push({ prop, cells, cellMax, cellMin, chemistry: "custom" });
    for (const c of corners) {
      const i = inputs(c);
      if (inputErrors(i).length) continue;
      const list = changed(suggest(i, COPTER, "ardupilot"));
      const writes = planWrites(Object.fromEntries(list.map((s) => [s.name, s.value])), (n) => defFor(n), COPTER, "ardupilot");
      expect(writes.filter((w) => w.flags.includes("hard")).map((w) => `${w.name}=${w.to}`), JSON.stringify(c)).toEqual([]);
    }
  });

  it("never proposes arming above a full pack", () => {
    for (let max = 3.5; max <= 4.5; max += 0.05)
      for (let min = 2.5; min <= 3.8; min += 0.05)
        for (const cells of [1, 2, 4, 6, 12, 24]) {
          const i = inputs({ cells, cellMax: max, cellMin: min, chemistry: "custom" });
          if (inputErrors(i).length) continue;
          const v = calculate(i);
          expect(v.battArm).toBeLessThan(v.batVoltMax);
        }
  });
});

describe("after the first hover", () => {
  const LEARNED = { ...COPTER, MOT_THST_HOVER: { value: 0.31 } };

  it("waits for the hover: a start value isn't learned", () => {
    // ArduPilot's default, and what this page itself just wrote (as the vehicle's f32).
    expect(afterHover(COPTER, "ardupilot")).toEqual([]);
    const written = calculate(inputs()).thrustHover;
    expect(afterHover({ ...COPTER, MOT_THST_HOVER: { value: Math.fround(written) } }, "ardupilot")).toEqual([]);
    // The board's own default, once the vehicle told it.
    const board = { ...COPTER, MOT_THST_HOVER: { value: Math.fround(0.39) } };
    expect(afterHover(board, "ardupilot", { MOT_THST_HOVER: 0.39 })).toEqual([]);
    expect(hoverLearned(0.2658931)).toBe(true);
    expect(hoverLearned(0)).toBe(false);
    expect(hoverLearned(undefined)).toBe(false);
  });

  it("says why it waits", () => {
    expect(hoverWait(COPTER, "ardupilot")?.why).toBe("hoverNotYet");
    expect(hoverWait({ ...COPTER, MOT_HOVER_LEARN: { value: 2 } }, "ardupilot")?.why).toBe("hoverNotYet");
    // Learning off: a hover would change nothing.
    expect(hoverWait({ ...COPTER, MOT_HOVER_LEARN: { value: 0 } }, "ardupilot")).toEqual({ why: "hoverLearnOff", param: "MOT_HOVER_LEARN" });
    expect(hoverWait(LEARNED, "ardupilot")).toBeNull();
  });

  it("passes the review with a low learned hover", () => {
    const v = { ...COPTER, MOT_THST_HOVER: { value: 0.15 } };
    const list = changed(afterHover(v, "ardupilot"));
    const writes = planWrites(Object.fromEntries(list.map((s) => [s.name, s.value])), (n) => defFor(n), v, "ardupilot");
    expect(writes.find((w) => w.name === "PSC_ACCZ_P")?.to).toBe(0.15);
    expect(writes.filter((w) => w.flags.includes("hard"))).toEqual([]);
  });

  it("follows the learned hover thrust", () => {
    const list = afterHover(LEARNED, "ardupilot");
    expect(list.map((s) => [s.name, s.value])).toEqual([
      ["ATC_THR_MIX_MAN", 0.5],
      ["PSC_ACCZ_P", 0.31],
      ["PSC_ACCZ_I", 0.62],
    ]);
  });

  it("asks 4.7 by the old name and unit", () => {
    const v: Record<string, { value: number } | undefined> = { ...LEARNED, PSC_D_ACC_P: { value: 0.05 }, PSC_D_ACC_I: { value: 0.1 } };
    delete v.PSC_ACCZ_P;
    delete v.PSC_ACCZ_I;
    const list = afterHover(v, "ardupilot");
    expect(list.find((s) => s.name === "PSC_ACCZ_P")).toMatchObject({ value: 0.31, current: 0.5 });
  });
});
