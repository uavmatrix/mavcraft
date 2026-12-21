import { describe, expect, it } from "vitest";
import { parseNumberText, stepNumber } from "./numberText";

describe("a typed number", () => {
  it("is no number when the field was cleared or holds junk", () => {
    for (const s of ["", "  ", "abc", "1,2,3", "-", "Infinity"]) expect(parseNumberText(s)).toBeNull();
  });
  it("takes a decimal point or comma", () => {
    expect(parseNumberText(" 10.5 ")).toBe(10.5);
    expect(parseNumberText("10,5")).toBe(10.5);
    expect(parseNumberText("0")).toBe(0);
  });
});

describe("the − and + buttons", () => {
  it("step without floating point noise", () => {
    expect(stepNumber(0.1, 0.2)).toBe(0.3);
  });
  it("stop at the range", () => {
    expect(stepNumber(0.05, -0.1, 0, 5)).toBe(0);
    expect(stepNumber(0, -0.1, 0, 5)).toBeNull();
    expect(stepNumber(100, 1, 1, 100)).toBeNull();
  });
  it("bring a value outside the range back only in the button's direction", () => {
    expect(stepNumber(3, 1, 10, 100)).toBe(10);
    expect(stepNumber(3, -1, 10, 100)).toBeNull();
  });
});
