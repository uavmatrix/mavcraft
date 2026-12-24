import { describe, expect, it } from "vitest";
import { parseMeasureText, parseNumberText, stepNumber } from "./numberText";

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

describe("a typed height or distance", () => {
  it("takes a decimal point or comma, but not what could be thousands", () => {
    expect(["45,5", "45.5", "-0,5", "0,125", "1500", "1.500"].map(parseMeasureText)).toEqual([45.5, 45.5, -0.5, 0.125, 1500, 1.5]);
    for (const s of ["1,500", "12,000", "1,000,000", "", "abc"]) expect(parseMeasureText(s)).toBeNull();
  });
});

const files = import.meta.glob(["../views/PlanView.tsx", "../components/{SurveyPanel,WeatherSection,FlightTools}.tsx"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("the number fields of Plan and the flight tools", () => {
  // Number("45,5") is NaN: what was typed went without a word.
  it("read what is typed with these, not with Number()", () => {
    expect(Object.keys(files)).toHaveLength(4);
    for (const [f, text] of Object.entries(files)) {
      expect(text, f).toContain("parseMeasureText(");
      expect(text, f).not.toMatch(/ Number\((text|v)\)/);
    }
  });
});

describe("a typed battery capacity", () => {
  it("takes a thousands separator", () => {
    for (const s of ["5000", "5,000", "5.000", "5 000", "5\u00a0000", "5\u202f000", "5'000", " 5,000 "]) expect(parseNumberText(s, true)).toBe(5000);
    expect(parseNumberText("12,500", true)).toBe(12500);
    expect(parseNumberText("1,000,000", true)).toBe(1000000);
  });
  it("still takes decimals and refuses junk", () => {
    expect(parseNumberText("5200.5", true)).toBe(5200.5);
    expect(parseNumberText("10,5", true)).toBe(10.5);
    expect(parseNumberText("0", true)).toBe(0);
    for (const s of ["", "1,2,3", "1,000.000", "5,0000,000", "abc"]) expect(parseNumberText(s, true)).toBeNull();
  });
  it("leaves other fields as they are", () => {
    expect(parseNumberText("1,000")).toBe(1);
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
