import { describe, expect, it } from "vitest";
import { rowWindow } from "./rowWindow";

describe("rowWindow", () => {
  it("renders only the rows in view plus overscan", () => {
    expect(rowWindow(0, 600, 24, 1500, 30)).toEqual({ start: 0, end: 55 });
    expect(rowWindow(24 * 500, 600, 24, 1500, 30)).toEqual({ start: 470, end: 555 });
  });
  it("never goes past the list", () => {
    expect(rowWindow(24 * 1490, 600, 24, 1500, 30)).toEqual({ start: 1460, end: 1500 });
    expect(rowWindow(1e9, 600, 24, 10, 30)).toEqual({ start: 10, end: 10 });
    expect(rowWindow(-50, 600, 24, 10, 30)).toEqual({ start: 0, end: 10 });
  });
  it("shows a first screenful before the list is laid out", () => {
    const w = rowWindow(0, 0, 0, 1500, 0);
    expect(w.start).toBe(0);
    expect(w.end).toBe(60);
  });
  it("keeps the work per open bounded however long the list is", () => {
    const w = rowWindow(0, 900, 24, 100_000);
    expect(w.end - w.start).toBeLessThan(120);
  });
});
