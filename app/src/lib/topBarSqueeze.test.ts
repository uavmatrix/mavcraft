// @ts-expect-error node typings are not installed in the app package
import { readFileSync } from "node:fs";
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

// A step without its rule in styles.css would hide nothing, and the bar's last buttons go off screen.
it("has a rule for every step", () => {
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  for (let level = 1; level <= SQUEEZE_MAX; level++) for (let step = 1; step <= level; step++) expect(css).toContain(`[data-squeeze-level="${level}"] [data-squeeze="${step}"]`);
});
