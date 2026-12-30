import { describe, expect, it } from "vitest";
import { CONFIRM_MIN_MS, CONFIRM_WINDOW_MS, confirmPress, secondPress, secondPresses } from "./confirmTwice";

// Every control that arms itself on the first press and sends on the second
// keeps that state until a timer clears it. Each must ask confirmPress(), so a
// new one can't take a double click as the confirmation.
const sources = import.meta.glob(["../**/*.ts", "../**/*.tsx", "!../**/*.test.ts", "!../**/*.test.tsx"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const SECOND_PRESS_TIMER = /setTimeout\(\(\) => set\w+\(null\), ?(CONFIRM_WINDOW_MS|3000)\)/;

// The other kind keeps asking until it loses the focus: delete a file, erase the
// logs, replace the open plan. Written by hand as "if not asking, ask", it took
// the second click of a double click as the answer. useSecondPress() doesn't.
const BY_HAND = /\bset\w*(Confirm|Sure|Really)\w*\(/;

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

describe("a button that deletes or replaces on its second press", () => {
  it("never keeps its own yes or no", () => {
    expect(Object.entries(sources).filter(([, text]) => BY_HAND.test(text)).map(([f]) => f)).toEqual([]);
  });

  it("asks first, and does not take a double click as the answer", () => {
    const first = secondPress(null, "a.log", 1000);
    expect(first).toEqual({ asked: { key: "a.log", at: 1000 }, confirmed: false });
    for (const gap of [0, 8, 120, 500, CONFIRM_MIN_MS - 1]) expect(secondPress(first.asked, "a.log", 1000 + gap)).toEqual({ asked: first.asked, confirmed: false });
  });

  it("takes a press made after the question could be read, however late", () => {
    const { asked } = secondPress(null, "a.log", 1000);
    expect(secondPress(asked, "a.log", 1000 + CONFIRM_MIN_MS)).toEqual({ asked: null, confirmed: true });
    expect(secondPress(asked, "a.log", 60_000).confirmed).toBe(true);
  });

  it("remembers the first press by itself, before anything is drawn again", () => {
    let now = 0;
    const shown: (string | null)[] = [];
    const del = secondPresses((key) => shown.push(key), () => now);
    expect([del.press("a"), del.press("a")]).toEqual([false, false]);
    now = CONFIRM_MIN_MS;
    expect(del.press("a")).toBe(true);
    expect(shown).toEqual(["a", "a", null]);
    // Saving found that the name is taken: the second click of that double click doesn't replace it.
    del.ask();
    expect(del.press()).toBe(false);
    del.drop();
    now = 9000;
    expect(del.press()).toBe(false);
  });

  it("asks anew for another row", () => {
    const { asked } = secondPress(null, "a.log", 1000);
    expect(secondPress(asked, "b.log", 9000)).toEqual({ asked: { key: "b.log", at: 9000 }, confirmed: false });
  });
});
