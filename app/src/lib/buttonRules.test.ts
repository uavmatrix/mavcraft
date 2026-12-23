import { describe, expect, it } from "vitest";
import type { Telemetry } from "./core";
import { useUnits, UNIT_PRESETS } from "./units";
import { blockingRule, fromShown, toShown, cleanCond, cleanConds, newCond, opsFor, rulesSig, SOURCE_KINDS, sourceKind, test, valueOf, type Cond } from "./buttonRules";

const servo = Array.from({ length: 16 }, () => 0);
servo[8] = 1900;
const rc = Array.from({ length: 18 }, () => 0);
rc[6] = 1100;
const T = { armed: true, mode: "LOITER", servo, rc, relay_on: 0b01, relay_present: 0b11, alt_rel: 12.4, battery_remaining: 55 } as unknown as Telemetry;

describe("values a rule reads", () => {
  it("reads armed, mode, outputs, RC, relays and gadget values", () => {
    expect(valueOf("armed", T)).toBe(1);
    expect(valueOf("mode", T)).toBe("LOITER");
    expect(valueOf("servo:9", T)).toBe(1900);
    expect(valueOf("rc:7", T)).toBe(1100);
    expect(valueOf("relay:1", T)).toBe(1);
    expect(valueOf("relay:2", T)).toBe(0);
    expect(valueOf("battery_remaining", T)).toBe(55);
  });

  it("is unknown where the vehicle reports nothing", () => {
    expect(valueOf("armed", null)).toBeUndefined();
    // Output 3 isn't in SERVO_OUTPUT_RAW (0); relay 3 isn't configured.
    expect(valueOf("servo:3", T)).toBeUndefined();
    expect(valueOf("relay:3", T)).toBeUndefined();
    expect(valueOf("mav:FOO.bar", T)).toBeUndefined();
  });
});

describe("rules", () => {
  it("compares", () => {
    expect(test({ v: "servo:9", op: "gt", x: 1800 }, T)).toBe(true);
    expect(test({ v: "servo:9", op: "lt", x: 1800 }, T)).toBe(false);
    expect(test({ v: "servo:9", op: "eq", x: 1900 }, T)).toBe(true);
    expect(test({ v: "servo:9", op: "ne", x: 1900 }, T)).toBe(false);
    expect(test({ v: "mode", op: "eq", x: "LOITER" }, T)).toBe(true);
    expect(test({ v: "mode", op: "ne", x: "LOITER" }, T)).toBe(false);
    expect(test({ v: "armed", op: "eq", x: 0 }, T)).toBe(false);
    expect(test({ v: "servo:3", op: "gt", x: 0 }, T)).toBeUndefined();
  });

  it("blocks on the first rule that holds, or whose value is unknown", () => {
    const rules: Cond[] = [
      { v: "armed", op: "eq", x: 0 },
      { v: "servo:9", op: "gt", x: 1800 },
    ];
    expect(blockingRule(rules, T)).toEqual({ cond: rules[1], unknown: false });
    expect(blockingRule([{ v: "servo:3", op: "gt", x: 1 }], T)).toEqual({ cond: { v: "servo:3", op: "gt", x: 1 }, unknown: true });
    expect(blockingRule([{ v: "armed", op: "eq", x: 0 }], T)).toBeNull();
    expect(blockingRule(undefined, T)).toBeNull();
  });

  it("only offers equality for on/off and mode values", () => {
    expect(opsFor("armed")).toEqual(["eq", "ne"]);
    expect(opsFor("mode")).toEqual(["eq", "ne"]);
    expect(opsFor("relay:2")).toEqual(["eq", "ne"]);
    expect(opsFor("servo:2")).toContain("lt");
    expect(sourceKind("alt_rel")).toBe("field");
  });

  it("changes its signature only when a result changes", () => {
    const c: Cond = { v: "servo:9", op: "gt", x: 1800 };
    const a = rulesSig([c, undefined], T);
    expect(rulesSig([c, undefined], { ...T, servo: servo.map((v, i) => (i === 8 ? 1850 : v)) })).toBe(a);
    expect(rulesSig([c, undefined], { ...T, servo: servo.map((v, i) => (i === 8 ? 1100 : v)) })).not.toBe(a);
  });
});

describe("stored rules", () => {
  it("keeps good rules and drops anything else", () => {
    for (const k of SOURCE_KINDS) expect(cleanCond(newCond(k))).toEqual(newCond(k));
    expect(cleanCond({ v: "mav:SERVO_OUTPUT_RAW.servo9_raw", op: "gt", x: 1800 })).not.toBeNull();
    for (const v of ["mav:SERVO_OUTPUT_RAW#2.servo1_raw", "mav:BATTERY_STATUS#2.voltages[3]", "mav:NAMED_VALUE_FLOAT#my temp.1.value"]) expect(cleanCond({ v, op: "gt", x: 3 })).toEqual({ v, op: "gt", x: 3 });
    expect(cleanCond({ v: "mav:SERVO_OUTPUT_RAW#.servo1_raw", op: "gt", x: 3 })).toBeNull();
    expect(cleanCond({ v: "armed", op: "gt", x: 0 })).toBeNull();
    expect(cleanCond({ v: "mode", op: "eq", x: 3 })).toBeNull();
    expect(cleanCond({ v: "servo:99", op: "gt", x: 1 })).toBeNull();
    expect(cleanCond({ v: "x;drop", op: "gt", x: 1 })).toBeNull();
    expect(cleanCond({ v: "alt_rel", op: "lt", x: Infinity })).toBeNull();
    expect(cleanConds([newCond("armed"), null, newCond("rc"), newCond("servo"), newCond("relay")])).toHaveLength(3);
    expect(cleanConds([])).toBeUndefined();
  });
});

describe("review fixes", () => {
  it("never reads another value for a key that names none", () => {
    expect(valueOf("no_such_value", T)).toBeUndefined();
    expect(cleanCond({ v: "mav:POWER_STATUS.Vcc", op: "lt", x: 4.8 })).not.toBeNull();
  });

  it("treats relays as unknown until RELAY_STATUS says they exist", () => {
    expect(valueOf("relay:1", { ...T, relay_present: 0 })).toBeUndefined();
  });

  it("keeps thresholds in their own units when the display units change", () => {
    const c: Cond = { v: "alt_rel", op: "lt", x: 5 };
    useUnits.setState(UNIT_PRESETS.imperial);
    try {
      // 12.4 m is still above 5 m, though it shows as about 40.7 ft.
      expect(test(c, T)).toBe(false);
      expect(toShown("alt_rel", 5)).toBeCloseTo(16.4, 1);
      expect(fromShown("alt_rel", 16.404)).toBeCloseTo(5, 2);
    } finally {
      useUnits.setState(UNIT_PRESETS.metric);
    }
  });
});
