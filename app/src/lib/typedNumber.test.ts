import { describe, expect, it } from "vitest";
import { leftNumber, typedNumber } from "./typedNumber";

describe("a number while it is typed", () => {
  const chan = { min: 900, max: 2100, whole: true };

  it("waits until the number is inside the limits", () => {
    expect(["1", "12", "120", "1200"].map((s) => typedNumber(s, chan))).toEqual([null, null, null, 1200]);
    expect(typedNumber("12000", chan)).toBeNull();
  });

  it("takes nothing from a cleared or half-typed field", () => {
    for (const s of ["", " ", "-", "abc"]) {
      expect(typedNumber(s, {})).toBeNull();
      expect(leftNumber(s, {})).toBeNull();
    }
  });

  it("reads negative, decimal and zero values", () => {
    expect(typedNumber("-50", { min: -100, max: 100 })).toBe(-50);
    expect(typedNumber("0.5", { min: 0.1 })).toBe(0.5);
    expect(typedNumber("0,5", { min: 0.1 })).toBe(0.5);
    expect(typedNumber("0", { min: 0, whole: true })).toBe(0);
  });

  it("holds the number inside the limits when the field is left", () => {
    expect(leftNumber("5", chan)).toBe(900);
    expect(leftNumber("9999", chan)).toBe(2100);
    expect(leftNumber("1200.4", chan)).toBe(1200);
  });
});
