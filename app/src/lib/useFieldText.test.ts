import { describe, expect, it } from "vitest";
import { settledText } from "./useFieldText";

describe("a parameter field after a write", () => {
  it("shows what the vehicle stored, also when that isn't what was asked for", () => {
    expect(settledText("12", "12", "12", "14", true)).toBe("12");
    expect(settledText("12", "12", "14", "14", true)).toBe("14");
  });
  it("goes back to the vehicle's value when the write failed", () => {
    expect(settledText("12", "12", undefined, "14", true)).toBe("14");
  });
  it("leaves newer typing and another parameter's field alone", () => {
    expect(settledText("13", "12", undefined, "14", true)).toBe("13");
    expect(settledText("12", "12", undefined, "14", false)).toBe("12");
  });
});
