import { describe, expect, it } from "vitest";
import { CLEAR_MS, evaluateRules, newRule, normalizeRule, normalizeRules, rawKeys, samplesFor, test as cmpTest, type RuleState, type Sample, type WarnRule } from "./warnRules";

const sample = (sysid: number, values: Record<string, number>, o: Partial<Sample> = {}): Sample => ({
  sysid,
  active: sysid === 1,
  armed: true,
  read: (k) => values[k] ?? NaN,
  ...o,
});

/** Run a rule over a series of values for vehicle 1, 100 ms apart; returns the times it fired. */
function run(rule: WarnRule, values: number[], dt = 100, o: Partial<Sample> = {}) {
  const st: RuleState = new Map();
  const at: number[] = [];
  values.forEach((v, i) => {
    for (const f of evaluateRules([rule], [sample(1, { rpm: v }, o)], st, i * dt)) at.push(f.repeat ? -i * dt : i * dt);
  });
  return at;
}

describe("comparisons", () => {
  it("compares and never fires on missing data", () => {
    expect(cmpTest("gt", 5, 4)).toBe(true);
    expect(cmpTest("gt", 4, 4)).toBe(false);
    expect(cmpTest("ge", 4, 4)).toBe(true);
    expect(cmpTest("lt", 3, 4)).toBe(true);
    expect(cmpTest("le", 4.0000000001, 4)).toBe(true);
    expect(cmpTest("eq", 0.1 + 0.2, 0.3)).toBe(true);
    expect(cmpTest("ne", 1, 0)).toBe(true);
    expect(cmpTest("ne", NaN, 0)).toBe(false);
    expect(cmpTest("lt", NaN, 10)).toBe(false);
  });
});

describe("evaluateRules", () => {
  const rpm = newRule({ key: "rpm", cmp: "gt", value: 5000, holdS: 0.3, repeatS: 0 });

  it("fires once the condition has held for the hold time", () => {
    // 100 ms steps: above from t=100; hold 300 ms → fires at t=400.
    expect(run(rpm, [4000, 5100, 5200, 5300, 5400, 5500, 5600])).toEqual([400]);
  });

  it("a dip below restarts the hold time", () => {
    expect(run(rpm, [5100, 5100, 4900, 5100, 5100, 5100, 5100])).toEqual([600]);
  });

  it("stays quiet until the condition clears, then can fire again", () => {
    const steps = CLEAR_MS / 100;
    const vals = [5100, 5100, 5100, 5100, ...Array(steps + 1).fill(4000), 5100, 5100, 5100, 5100];
    const at = run(rpm, vals);
    expect(at.length).toBe(2);
  });

  it("a short dip does not end the episode (no chatter)", () => {
    const vals = [5100, 5100, 5100, 5100, 4000, 4000, 5100, 5100, 5100, 5100, 5100];
    expect(run(rpm, vals)).toEqual([300]);
  });

  it("repeats while it lasts when asked", () => {
    const r = { ...rpm, holdS: 0, repeatS: 0.5 };
    const at = run(r, Array(12).fill(6000));
    expect(at).toEqual([0, -500, -1000]);
  });

  it("only while armed", () => {
    const r = { ...rpm, holdS: 0, armedOnly: true };
    expect(run(r, [6000, 6000], 100, { armed: false })).toEqual([]);
    expect(run(r, [6000, 6000], 100, { armed: true })).toEqual([0]);
  });

  it("skips rules that are off", () => {
    expect(run({ ...rpm, on: false, holdS: 0 }, [6000, 6000])).toEqual([]);
  });

  it("uses the threshold in the units the values are read in", () => {
    const r = newRule({ key: "alt", cmp: "gt", value: 100, holdS: 0 }); // 100 m
    const st: RuleState = new Map();
    // Values in feet: 300 ft is below 328 ft.
    const ft = (x: number) => x * 3.28084;
    expect(evaluateRules([r], [sample(1, { alt: 300 })], st, 0, (q) => ft(q.value))).toEqual([]);
    expect(evaluateRules([r], [sample(1, { alt: 330 })], st, 100, (q) => ft(q.value)).length).toBe(1);
  });

  it("keeps each vehicle's state apart", () => {
    const r = newRule({ key: "rpm", cmp: "gt", value: 10, holdS: 0, vehicle: "all", repeatS: 0 });
    const st: RuleState = new Map();
    const a = evaluateRules([r], [sample(1, { rpm: 20 }), sample(2, { rpm: 5 })], st, 0);
    expect(a.map((f) => f.sysid)).toEqual([1]);
    const b = evaluateRules([r], [sample(1, { rpm: 20 }), sample(2, { rpm: 20 })], st, 100);
    expect(b.map((f) => f.sysid)).toEqual([2]);
  });

  it("forgets deleted rules and gone vehicles", () => {
    const r = newRule({ key: "rpm", cmp: "gt", value: 10, holdS: 0, vehicle: "all" });
    const st: RuleState = new Map();
    evaluateRules([r], [sample(1, { rpm: 20 }), sample(2, { rpm: 20 })], st, 0);
    expect(st.size).toBe(2);
    evaluateRules([r], [sample(1, { rpm: 20 })], st, 100);
    expect(st.size).toBe(1);
    evaluateRules([], [sample(1, { rpm: 20 })], st, 200);
    expect(st.size).toBe(0);
  });
});

describe("samplesFor", () => {
  const ss = [sample(1, {}), sample(2, {}), sample(3, {})];
  it("picks the active vehicle, all of them or one", () => {
    expect(samplesFor(newRule({ vehicle: "active" }), ss).map((s) => s.sysid)).toEqual([1]);
    expect(samplesFor(newRule({ vehicle: "all" }), ss).map((s) => s.sysid)).toEqual([1, 2, 3]);
    expect(samplesFor(newRule({ vehicle: 3 }), ss).map((s) => s.sysid)).toEqual([3]);
    expect(samplesFor(newRule({ vehicle: 9 }), ss)).toEqual([]);
  });
});

describe("saved rules", () => {
  it("fills missing fields and drops broken entries", () => {
    const r = normalizeRule({ key: "mav:ESC_TELEMETRY_1_TO_4.rpm[0]", cmp: "bogus" as never, holdS: -3, vehicle: 0 });
    expect(r).toMatchObject({ key: "mav:ESC_TELEMETRY_1_TO_4.rpm[0]", cmp: "gt", holdS: 0, vehicle: "active", on: true, speak: true });
    expect(normalizeRules([null, { key: "" }, { key: "alt_rel", value: -5 }, 3]).map((x) => x.value)).toEqual([-5]);
    expect(normalizeRules("nope")).toEqual([]);
  });

  it("lists the raw fields enabled rules need polled", () => {
    const rules = [newRule({ key: "mav:RPM.rpm1" }), newRule({ key: "mav:RPM.rpm1" }), newRule({ key: "alt_rel" }), newRule({ key: "mav:X.y", on: false })];
    expect(rawKeys(rules)).toEqual(["mav:RPM.rpm1"]);
  });
});
