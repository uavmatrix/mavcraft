import { describe, expect, it } from "vitest";
import { numFieldValue } from "./NumField";

describe("NumField commit", () => {
  // Takeoff altitude 10 m, min 1 (Vehicle drawer).
  it("keeps the saved value when the box is emptied", () => {
    expect(numFieldValue("", "10", 10, 1)).toBeNull();
    expect(numFieldValue("   ", "10", 10, 1)).toBeNull();
  });
  it("commits a valid new value", () => {
    expect(numFieldValue("25", "10", 10, 1)).toBe(25);
    expect(numFieldValue("7.5", "10", 10, 1)).toBe(7.5);
  });
  it("clamps to min and max", () => {
    expect(numFieldValue("0", "10", 10, 1)).toBe(1);
    expect(numFieldValue("500", "10", 10, 1, 100)).toBe(100);
  });
  it("ignores invalid and unchanged text", () => {
    expect(numFieldValue("abc", "10", 10, 1)).toBeNull();
    expect(numFieldValue("10", "10", 10, 1)).toBeNull();
    // A rounded display (394 ft for 120.1 m) re-committed would drift the setting.
    expect(numFieldValue("394", "394", 120.1, 0)).toBeNull();
  });
});
