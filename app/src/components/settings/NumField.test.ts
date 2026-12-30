import { describe, expect, it } from "vitest";
import { numFieldValue, whileTyping } from "./NumField";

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

describe("NumField that commits while typing", () => {
  it("takes a number in range and waits with anything unfinished", () => {
    expect(whileTyping("12", 5, 0, 60)).toBe(12);
    expect(whileTyping("-1.5", 0.5, -5, 5)).toBe(-1.5);
    // Cleared, a minus sign (a number box gives ""), out of range, no change.
    expect(whileTyping("", 5, 0, 60)).toBeNull();
    expect(whileTyping("120", 5, 0, 60)).toBeNull();
    expect(whileTyping("5", 5, 0, 60)).toBeNull();
  });
  it("is what the simulator's failures and wind use: a box of their own put a 0 in the way of a minus sign", () => {
    const raw = import.meta.glob("../SimFaults.tsx", { query: "?raw", import: "default", eager: true })["../SimFaults.tsx"] as string;
    expect(raw).toContain("<NumField");
    expect(raw).not.toContain('type="number"');
  });
});
