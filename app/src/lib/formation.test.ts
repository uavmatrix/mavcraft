import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false, onCoreEvent: vi.fn() }));

import { SHAPES, leaveText, settingsFrom, slot } from "./formation";

describe("formation slots (the dialog's pictures, mirroring the core)", () => {
  it("matches the core's shapes", () => {
    expect(slot("vee", 0, 4, 15)).toEqual([-15, 15]);
    expect(slot("vee", 1, 4, 15)).toEqual([-15, -15]);
    expect(slot("vee", 2, 4, 15)).toEqual([-30, 30]);
    expect(slot("column", 1, 4, 15)).toEqual([-30, 0]);
    expect(slot("lineAbreast", 1, 4, 15)[1]).toBe(-15);
  });

  it("never puts two wingmen on one spot", () => {
    for (const s of SHAPES) {
      for (let n = 1; n <= 20; n++) {
        const pts = Array.from({ length: n }, (_, i) => slot(s, i, n, 10));
        for (let i = 0; i < n; i++) {
          expect(Math.hypot(...pts[i])).toBeGreaterThan(9.9);
          for (let j = i + 1; j < n; j++) expect(Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1])).toBeGreaterThanOrEqual(4);
        }
      }
    }
  });
});

describe("settings and reasons", () => {
  it("clamps like the core", () => {
    expect(settingsFrom({ shape: "box", gap: 1, altStep: 99 })).toEqual({ shape: "box", gap: 5, altStep: 20 });
    expect(settingsFrom({ shape: "vee", gap: NaN, altStep: NaN })).toEqual({ shape: "vee", gap: 15, altStep: 5 });
  });

  it("says why a wingman left", () => {
    expect(leaveText({ reason: "tooFar", metres: 1200 })).toEqual({ key: "formation.leave.tooFar", vars: { m: 1200 } });
    expect(leaveText({ reason: "otherCommand" }).key).toBe("formation.leave.otherCommand");
  });
});
