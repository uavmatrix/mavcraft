import { describe, expect, it } from "vitest";
import { FIELDS, field, isMav } from "./fields";
import { EXAMPLE_T, exampleBrief, exampleValue, exampleWave } from "./gadgetExample";
import { GAUGE_PRESETS, slipBall, turnRate } from "./instruments";
import { WEATHER_DEFAULTS, assess } from "./weather";

const fields = [...FIELDS.map((f) => f.key), ...GAUGE_PRESETS.map((p) => p.field)];

describe("example values", () => {
  it("has a number for every value a gadget can be offered for", () => {
    for (const key of fields) expect(Number.isFinite(exampleValue(field(key))), key).toBe(true);
  });

  it("puts a raw MAVLink value inside its scale", () => {
    const f = field("mav:RPM.rpm1");
    expect(isMav(f.key)).toBe(true);
    expect(exampleValue(f)).toBeGreaterThan(f.min);
    expect(exampleValue(f)).toBeLessThan(f.max);
  });

  it("moves in a graph, even around zero", () => {
    for (const key of fields) {
      const f = field(key);
      expect(exampleWave(f, 1), key).not.toBe(exampleWave(f, 2));
    }
  });

  it("turns gently, with the ball near the middle", () => {
    expect(turnRate(EXAMPLE_T)).toBeGreaterThan(1);
    expect(turnRate(EXAMPLE_T)).toBeLessThan(6);
    expect(Math.abs(slipBall(EXAMPLE_T))).toBeLessThan(0.3);
  });

  it("shows weather to fly in", () => {
    const b = exampleBrief(1_800_001_234);
    for (const h of b.surface?.slice(0, 8) ?? []) expect(assess(h, WEATHER_DEFAULTS, b.aloft, b.kp).verdict).toBe("go");
  });

  it("starts the weather in the hour it is now", () => {
    const hours = exampleBrief(1_800_001_234).surface ?? [];
    expect(hours[0].t).toBeLessThanOrEqual(1_800_001_234);
    expect(hours[1].t).toBeGreaterThan(1_800_001_234);
  });
});
