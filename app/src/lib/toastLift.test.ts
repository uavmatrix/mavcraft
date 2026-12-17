import { describe, expect, it } from "vitest";
import { toastBottom } from "./toastLift";

describe("toastBottom", () => {
  it("sits above the Messages strip when nothing is at the bottom", () => {
    expect(toastBottom(140, 900, {})).toBe(140);
    expect(toastBottom(140, 900, { flightStrip: { top: 700 } })).toBe(140);
  });
  it("goes above a sub's mode bar and cards on the main-view HUD", () => {
    expect(toastBottom(140, 900, { subModes: { top: 720 } })).toBe(188);
    expect(toastBottom(140, 900, { subModes: { top: 720 }, subLights: { top: 690 } })).toBe(218);
  });
  it("doesn't come down for a control that is already lower", () => {
    expect(toastBottom(140, 900, { subModes: { top: 800 } })).toBe(140);
  });
});
