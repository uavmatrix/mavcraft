import { describe, expect, it } from "vitest";
import { TITLE_MAX, cleanTitle, coloredTitle, titleLift, titleStyleOf } from "./groupTitle";

describe("group titles", () => {
  it("keep a clean title", () => {
    expect(cleanTitle("  Camera  ")).toBe("Camera");
    expect(cleanTitle("   ")).toBeUndefined();
    expect(cleanTitle(42)).toBeUndefined();
    expect(cleanTitle("x".repeat(80))).toHaveLength(TITLE_MAX);
  });
  it("sit above the box only as a tab or in the border", () => {
    expect(titleStyleOf(undefined)).toBe("inline");
    expect(titleStyleOf("nope")).toBe("inline");
    expect(titleLift("Mission", "tab")).toBe(16);
    expect(titleLift("Mission", "border")).toBe(7);
    expect(titleLift("Mission", "band")).toBe(0);
    expect(titleLift(undefined, "tab")).toBe(0);
  });
  it("take a colour only where one shows", () => {
    expect(coloredTitle("band")).toBe(true);
    expect(coloredTitle("border")).toBe(true);
    expect(coloredTitle("inline")).toBe(false);
  });
});
