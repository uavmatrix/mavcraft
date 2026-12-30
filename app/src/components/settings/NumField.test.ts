import { describe, expect, it } from "vitest";
import { numFieldValue } from "./NumField";

describe("NumField commit", () => {
  // Takeoff altitude 10 m, min 1 (Vehicle drawer).
  it("keeps the saved value when the box is emptied", () => {
    expect(numFieldValue("", 10, 1)).toBeNull();
    expect(numFieldValue("   ", 10, 1)).toBeNull();
  });
  it("commits a valid new value", () => {
    expect(numFieldValue("25", 10, 1)).toBe(25);
    expect(numFieldValue("7.5", 10, 1)).toBe(7.5);
  });
  it("clamps to min and max", () => {
    expect(numFieldValue("0", 10, 1)).toBe(1);
    expect(numFieldValue("500", 10, 1, 100)).toBe(100);
  });
  it("ignores invalid text and the saved value", () => {
    expect(numFieldValue("abc", 10, 1)).toBeNull();
    expect(numFieldValue("10", 10, 1)).toBeNull();
  });
  // The box rounds what it shows: 394 ft for 120.1 m (394.03 ft).
  it("commits nothing when the box was only visited, and the rounded number when it was typed", () => {
    expect(numFieldValue(null, 394.03, 0)).toBeNull();
    expect(numFieldValue("394", 394.03, 0)).toBe(394);
  });
});

describe("the simulator's failures and wind", () => {
  it("use this box: one of their own put a 0 in the way of a minus sign", () => {
    // The box is empty to the app while only the minus sign is there.
    expect(numFieldValue("", 0.5, -5, 5)).toBeNull();
    expect(numFieldValue("-1.5", 0.5, -5, 5)).toBe(-1.5);
    const raw = import.meta.glob("../SimFaults.tsx", { query: "?raw", import: "default", eager: true })["../SimFaults.tsx"] as string;
    expect(raw).toContain("<NumField live");
    expect(raw).not.toContain('type="number"');
  });
});
