import { describe, expect, it } from "vitest";
import { typedParam } from "./paramTyped";

describe("typedParam", () => {
  it("reads a decimal comma like a point", () => {
    expect(typedParam("6,25", 9)).toBe(6.25);
    expect(typedParam(" -0.05 ", 9)).toBe(-0.05);
    expect(typedParam("0x10", 6)).toBe(16);
  });
  it("doesn't guess what a comma means in a whole number", () => {
    expect(typedParam("3,000", 4)).toBeNaN();
    expect(typedParam("3000", 4)).toBe(3000);
  });
  it("gives no number for text or an empty field, never 0", () => {
    expect(typedParam("abc", 9)).toBeNaN();
    expect(typedParam("", 9)).toBeNaN();
    expect(typedParam("1,2,3", 9)).toBeNaN();
  });
});
