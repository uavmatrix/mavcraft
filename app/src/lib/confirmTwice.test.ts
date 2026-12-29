import { describe, expect, it } from "vitest";
import { CONFIRM_MIN_MS, CONFIRM_WINDOW_MS, confirmPress } from "./confirmTwice";

// Every control that arms itself on the first press and sends on the second
// keeps that state until a timer clears it. Each must ask confirmPress(), so a
// new one can't take a double click as the confirmation.
const sources = import.meta.glob(["../**/*.ts", "../**/*.tsx", "!../**/*.test.ts", "!../**/*.test.tsx"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const SECOND_PRESS_TIMER = /setTimeout\(\(\) => set\w+\(null\), ?(CONFIRM_WINDOW_MS|3000)\)/;

describe("a button that needs a second press", () => {
  it("is the rule behind every second-press control", () => {
    const files = Object.entries(sources).filter(([, text]) => SECOND_PRESS_TIMER.test(text));
    expect(files.map(([f]) => f).sort()).toEqual([
      "../components/ButtonPanel.tsx",
      "../components/FlightGadget.tsx",
      "../components/VehicleActions.tsx",
    ]);
    for (const [file, text] of files) expect(text, file).toMatch(/confirmPress\(/);
  });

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
