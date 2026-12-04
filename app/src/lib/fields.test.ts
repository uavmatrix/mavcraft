import { describe, expect, it } from "vitest";
import { level } from "./fields";

describe("gadget thresholds", () => {
  it("high is bad", () => {
    expect(level(10, "high", 28, 34)).toBe("ok");
    expect(level(30, "high", 28, 34)).toBe("warn");
    expect(level(40, "high", 28, 34)).toBe("crit");
  });
  it("low is bad", () => {
    expect(level(50, "low", 30, 15)).toBe("ok");
    expect(level(20, "low", 30, 15)).toBe("warn");
    expect(level(10, "low", 30, 15)).toBe("crit");
  });
  it("both directions", () => {
    expect(level(-40, "both", 35, 45)).toBe("warn");
    expect(level(50, "both", 35, 45)).toBe("crit");
    expect(level(NaN, "both", 35, 45)).toBe("ok");
  });
});
