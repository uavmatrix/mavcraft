import { describe, expect, it } from "vitest";
import { INPUTS, changedConfigs, configOk, ruleOk, sameRules, shownServos } from "./mspServos";

const c = { min: 1000, max: 2000, middle: 1500, rate: 100 };
const r = { target: 0, input: 11, rate: 100, speed: 0, condition: -1 };

describe("MSP servos", () => {
  it("names INAV's inputs by id", () => {
    const by = (id: number) => INPUTS.find((i) => i.id === id);
    expect(by(0)?.key).toBe("stabRoll");
    expect(by(8)).toEqual({ id: 8, key: "rc", ch: 5 });
    expect(by(15)).toEqual({ id: 15, key: "rc", ch: 9 });
    expect(by(22)).toEqual({ id: 22, key: "rc", ch: 16 });
    expect(by(42)).toEqual({ id: 42, key: "rc", ch: 17 });
    expect(by(59)).toEqual({ id: 59, key: "rc", ch: 34 });
    expect(by(37)).toEqual({ id: 37, key: "gvar", ch: 7 });
    expect(by(60)).toBeUndefined();
    expect(new Set(INPUTS.map((i) => i.id)).size).toBe(60);
  });

  it("checks settings and rules like INAV's CLI", () => {
    expect(configOk(c)).toBe(true);
    expect(configOk({ ...c, middle: 2100 })).toBe(false);
    expect(configOk({ ...c, min: 499 })).toBe(false);
    expect(configOk({ ...c, rate: -125 })).toBe(true);
    expect(configOk({ ...c, rate: 126 })).toBe(false);
    expect(ruleOk(r, 18)).toBe(true);
    expect(ruleOk({ ...r, rate: 0 }, 18)).toBe(false);
    expect(ruleOk({ ...r, target: 18 }, 18)).toBe(false);
    expect(ruleOk({ ...r, input: 60 }, 18)).toBe(false);
    expect(ruleOk({ ...r, condition: 64 }, 18)).toBe(false);
    expect(ruleOk({ ...r, speed: 256 }, 18)).toBe(false);
  });

  it("finds changes and servos to show", () => {
    expect(changedConfigs([c, c], [c, { ...c, rate: -100 }])).toEqual([[1, { ...c, rate: -100 }]]);
    expect(sameRules([r], [{ ...r }])).toBe(true);
    expect(sameRules([r], [{ ...r, speed: 1 }])).toBe(false);
    const configs = Array(18).fill(c);
    expect(shownServos([{ ...r, target: 12 }], configs, false)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 12]);
    expect(shownServos([], configs, true)).toHaveLength(18);
  });
});
