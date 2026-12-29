import { describe, expect, it } from "vitest";
import { CONFIRM_MIN_MS, CONFIRM_WINDOW_MS, confirmPress } from "./confirmTwice";

describe("a button that needs a second press", () => {
  it("asks on the first press", () => {
    expect(confirmPress(null, 1000)).toBe("ask");
  });

  it("does not take a double click, a double tap or a bouncing mouse button as the confirmation", () => {
    // A worn mouse switch bounces within a few ms, a double tap is about 100 ms, a slow double click up to 500 ms.
    for (const gap of [0, 8, 120, 300, 500, CONFIRM_MIN_MS - 1]) expect(confirmPress(1000, 1000 + gap)).toBe("ignore");
  });

  it("confirms on a second press made after the new label could be read", () => {
    expect(confirmPress(1000, 1000 + CONFIRM_MIN_MS)).toBe("confirm");
    expect(confirmPress(1000, 1000 + 1500)).toBe("confirm");
    expect(confirmPress(1000, 1000 + CONFIRM_WINDOW_MS)).toBe("confirm");
  });

  it("asks again once the time to confirm is over", () => {
    expect(confirmPress(1000, 1000 + CONFIRM_WINDOW_MS + 1)).toBe("ask");
  });

  it("ignores a press when the clock went backwards", () => {
    expect(confirmPress(1000, 900)).toBe("ignore");
  });
});
