import { describe, expect, it } from "vitest";
import { CALM, canInject, driftBack, driftBias, simIdentity, FAULTS, FAULT_DEFAULTS, WIND_PRESETS, cells, clearValues, defaultOf, faultValues, nextGust, windValues, type SimCtx } from "./simFaults";

const old: SimCtx = { oldGps: true, battV: 12.6, lat: 60 };
const neu: SimCtx = { ...old, oldGps: false };

describe("simulator failures", () => {
  it("only ever writes SIM_* parameters, and clears every one it sets", () => {
    for (const c of [old, neu])
      for (const id of FAULTS) {
        const on = faultValues(id, FAULT_DEFAULTS, c);
        const off = clearValues(id, c);
        expect(on.length).toBeGreaterThan(0);
        for (const [n] of [...on, ...off]) expect(n).toMatch(/^SIM_[A-Z0-9_]{1,12}$/);
        expect(off.map(([n]) => n).sort()).toEqual(on.map(([n]) => n).sort());
      }
  });

  it("uses the GPS names of the SITL release", () => {
    expect(faultValues("gpsLoss", FAULT_DEFAULTS, old)).toEqual([["SIM_GPS_DISABLE", 1]]);
    expect(faultValues("gpsLoss", FAULT_DEFAULTS, neu)).toEqual([["SIM_GPS1_ENABLE", 0]]);
    expect(clearValues("gpsLoss", neu)).toEqual([["SIM_GPS1_ENABLE", 1]]);
    expect(faultValues("gpsJam", FAULT_DEFAULTS, neu)).toEqual([["SIM_GPS1_JAM", 1]]);
  });

  it("turns the glitch distance into degrees of latitude", () => {
    const [[name, deg]] = faultValues("gpsGlitch", { ...FAULT_DEFAULTS, glitchM: 111.32 }, old);
    expect(name).toBe("SIM_GPS_GLITCH_X");
    expect(deg).toBeCloseTo(0.001, 7);
    expect(faultValues("gpsGlitch", { ...FAULT_DEFAULTS, glitchM: 50 }, neu)[0][0]).toBe("SIM_GPS1_GLTCH_X");
  });

  it("sets the thrust before the failed motor's mask", () => {
    expect(faultValues("motorFail", { ...FAULT_DEFAULTS, motor: 3, thrustPct: 40 }, old)).toEqual([
      ["SIM_ENGINE_MUL", 0.4],
      ["SIM_ENGINE_FAIL", 4],
    ]);
    expect(faultValues("motorFail", { ...FAULT_DEFAULTS, motor: 99, thrustPct: -5 }, old)).toEqual([
      ["SIM_ENGINE_MUL", 0],
      ["SIM_ENGINE_FAIL", 128],
    ]);
    expect(clearValues("motorFail", old)).toEqual([
      ["SIM_ENGINE_FAIL", 0],
      ["SIM_ENGINE_MUL", 1],
    ]);
  });

  it("drops the battery per cell and restores a full pack", () => {
    expect(cells(12.6)).toBe(3);
    expect(cells(16.8)).toBe(4);
    expect(cells(25.2)).toBe(6);
    expect(faultValues("battery", { ...FAULT_DEFAULTS, battery: "critical" }, { ...old, battV: 16.8 })).toEqual([["SIM_BATT_VOLTAGE", 13.8]]);
    expect(clearValues("battery", old)).toEqual([["SIM_BATT_VOLTAGE", 12.6]]);
  });

  it("knows the default of each name it sets, for leftovers from an earlier run", () => {
    expect(defaultOf("SIM_RC_FAIL", old)).toBe(0);
    expect(defaultOf("SIM_ENGINE_MUL", old)).toBe(1);
    expect(defaultOf("SIM_WIND_SPD", old)).toBe(0);
    expect(defaultOf("SIM_WIND_DIR_Z", old)).toBe(0);
    expect(defaultOf("SIM_GPS1_ENABLE", neu)).toBe(1);
    expect(defaultOf("SIM_SPEEDUP", old)).toBeNull();
  });
});

describe("simulator wind", () => {
  it("writes speed, direction, turbulence and vertical angle, gust added on top", () => {
    const w = WIND_PRESETS.windy;
    expect(windValues(w)).toEqual([
      ["SIM_WIND_SPD", 9],
      ["SIM_WIND_DIR", 270],
      ["SIM_WIND_TURB", 1.5],
      ["SIM_WIND_DIR_Z", 0],
    ]);
    expect(windValues(w, true)[0]).toEqual(["SIM_WIND_SPD", 13]);
    expect(windValues({ ...CALM, dir: -90, speed: 500 })).toContainEqual(["SIM_WIND_DIR", 270]);
    expect(windValues({ ...CALM, speed: 500 })[0]).toEqual(["SIM_WIND_SPD", 60]);
  });

  it("spaces gusts 6-15 s apart, 2-4 s long", () => {
    expect(nextGust(() => 0)).toEqual({ in: 6, for: 2 });
    expect(nextGust(() => 1)).toEqual({ in: 15, for: 4 });
  });
});

describe("simulator baro drift and identity", () => {
  it("follows the height offset SITL builds up, across rate changes", () => {
    expect(driftBias(undefined)).toBe(0);
    expect(driftBias({ rate: 0.5, since: 0, bias: 5 }, 10_000)).toBe(10);
    expect(driftBias({ rate: 0, since: 0, bias: 7 }, 99_000)).toBe(7);
  });

  it("drifts back the whole offset, however long it ran", () => {
    expect(driftBack(10)).toEqual({ rate: -1, secs: 10 });
    expect(driftBack(-600)).toEqual({ rate: 2, secs: 300 });
    const big = driftBack(1800 * 0.5 * 4);
    expect(big.rate).toBe(-5);
    expect(big.secs * 5).toBeCloseTo(3600);
  });

  it("keeps leftovers per model, slot and system id, as SITL keeps its parameters", () => {
    expect(simIdentity({ model: "quad", instance: 0, sysid: 1 })).not.toBe(simIdentity({ model: "plane", instance: 0, sysid: 1 }));
    expect(simIdentity({ model: "quad", instance: 0, sysid: 1 })).not.toBe(simIdentity({ model: "quad", instance: 0, sysid: 3 }));
  });
});

describe("which simulators take failures", () => {
  it("leaves PX4 simulators out (SIH has no SIM_ settings)", () => {
    const r = { instance: 0, sysid: 1, port: 5760, model: "px4-quadx", autopilot: "px4", alive: true } as never;
    expect(canInject(r)).toBe(false);
  });
});
