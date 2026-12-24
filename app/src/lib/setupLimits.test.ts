import { describe, expect, it } from "vitest";
import { cellDef, defFor } from "./tuning";

const pages = import.meta.glob<string>(["../components/Failsafe*.tsx", "../views/**/*.tsx", "!../**/*.test.tsx"], { query: "?raw", import: "default", eager: true });

/** The limits of every number box for a parameter, in the unit it shows. */
const boxes = (name: string) =>
  Object.values(pages).flatMap((s) =>
    [...s.matchAll(new RegExp(`<ParamNumber name="${name}"[^\n]*? min=\\{([-\\d.]+)\\} max=\\{([-\\d.]+)\\}`, "g"))].map((m) => [Number(m[1]), Number(m[2])]),
  );

// ArduPilot's documented ranges (@Range). A narrower box refuses a value the vehicle may even have.
describe("limits of the setup boxes", () => {
  it.each([
    ["RTL_ALT", 0.3, 3000, 2],
    // Below 0 for a tail motor that turns the other way (H_TAIL_TYPE 4).
    ["H_YAW_TRIM", -1, 1, 1],
    ["LEAK1_PIN", -1, 127, 1],
    ["WPNAV_SPEED", 0.1, 20, 1],
    ["PILOT_SPEED_UP", 0.2, 5, 1],
  ])("take %s from %d to %d", (name, lo, hi, n) => {
    const found = boxes(name);
    expect(found).toHaveLength(n);
    for (const [min, max] of found) {
      expect(min).toBeLessThanOrEqual(lo);
      expect(max).toBeGreaterThanOrEqual(hi);
    }
  });
  it("take the upper end on the tuning pages, and tuning level 0", () => {
    // 4.7 allows PSC_D_ACC_P 0.25, which is 2.5 as PSC_ACCZ_P.
    expect(defFor("PSC_ACCZ_P")?.hard[1]).toBe(2.5);
    expect(defFor("CRUISE_SPEED")?.hard[1]).toBe(100);
    expect(defFor("AUTOTUNE_LEVEL")?.hard[0]).toBe(0);
    expect(cellDef("PSC_VELXY_FF", "FF").hard[1]).toBe(10);
    expect(cellDef("PSC_VELZ_D", "D").hard[1]).toBe(2);
  });
});
