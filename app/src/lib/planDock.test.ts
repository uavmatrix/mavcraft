import { describe, expect, it } from "vitest";
import { swipesBar } from "./planDock";

describe("Plan's bar", () => {
  it("scrolls on a phone, and on a tablet held upright or sharing its screen", () => {
    expect(swipesBar(780, true, true)).toBe(true);
    expect(swipesBar(600, false, true)).toBe(true);
    expect(swipesBar(800, false, true)).toBe(true);
  });
  it("squeezes where all of it fits, and never on a computer: a mouse can't swipe", () => {
    expect(swipesBar(960, false, true)).toBe(false);
    expect(swipesBar(600, false, false)).toBe(false);
  });
});
