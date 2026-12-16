import { describe, expect, it } from "vitest";
import { nextSqueeze, SQUEEZE_MAX } from "./topBarSqueeze";

describe("top bar squeeze", () => {
  it("hides one more step while the bar overflows, up to the last", () => {
    expect(nextSqueeze(0, true)).toBe(1);
    expect(nextSqueeze(1, true)).toBe(2);
    expect(nextSqueeze(SQUEEZE_MAX, true)).toBe(SQUEEZE_MAX);
  });
  it("keeps its step when the bar fits", () => {
    expect(nextSqueeze(0, false)).toBe(0);
    expect(nextSqueeze(2, false)).toBe(2);
  });
});
