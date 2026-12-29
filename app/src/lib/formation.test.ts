import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false, onCoreEvent: vi.fn() }));

import { SHAPES, formationOf, leaveText, settingsFrom, slot, wingPlace } from "./formation";
import type { FormationStatus, FormationWing } from "./core";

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
    expect(leaveText({ reason: "otherCommand", command: "" }).key).toBe("formation.leave.otherCommand");
    expect(leaveText({ reason: "otherCommand", command: "flyTo" })).toEqual({ key: "formation.leave.otherCommandNamed", vars: { command: "flyTo" } });
  });
});

describe("a wingman's place", () => {
  const w = (state: "joining" | "inSlot", offBy: number | null): FormationWing => ({ sysid: 2, slot: 0, target: null, offBy, state });

  it("is in place only once it has reached its slot", () => {
    // The core says "in slot" from the moment it flies there.
    expect(wingPlace(w("inSlot", 29))).toBe("moving");
    expect(wingPlace(w("inSlot", 5.1))).toBe("moving");
    expect(wingPlace(w("inSlot", 5))).toBe("inPlace");
    expect(wingPlace(w("inSlot", 0.2))).toBe("inPlace");
  });

  it("gives a plane the room it needs to keep station", () => {
    expect(wingPlace(w("inSlot", 34), true)).toBe("inPlace");
    expect(wingPlace(w("inSlot", 34), false)).toBe("moving");
    expect(wingPlace(w("inSlot", 41), true)).toBe("moving");
  });

  it("is joining until its distance is known", () => {
    expect(wingPlace(w("inSlot", null))).toBe("joining");
    expect(wingPlace(w("joining", 0.2))).toBe("joining");
    expect(wingPlace({ sysid: 2, slot: 0, target: null, offBy: 1, state: "dropped", reason: "removed" })).toBe("dropped");
  });
});

describe("several formations", () => {
  const f = (leader: number, wing: [number, "inSlot" | "dropped"][], state: "running" | "stopped" = "running"): FormationStatus =>
    ({
      state,
      ...(state === "stopped" ? { reason: "user" } : { waiting: false }),
      leader,
      settings: null,
      sent: 0,
      wingmen: wing.map(([sysid, st], slot) => ({ sysid, slot, target: null, offBy: null, ...(st === "dropped" ? { state: "dropped", reason: "removed" } : { state: "inSlot" }) })),
    }) as FormationStatus;

  it("finds the running formation a vehicle is in, and its role", () => {
    const list = [f(1, [[2, "inSlot"], [3, "dropped"]]), f(4, [[3, "inSlot"]]), f(6, [[7, "inSlot"]], "stopped")];
    expect(formationOf(list, 1)?.role).toBe("leader");
    expect(formationOf(list, 2)).toMatchObject({ role: "wingman", status: { leader: 1 } });
    // #3 left #1's formation and flies in #4's.
    expect(formationOf(list, 3)).toMatchObject({ role: "wingman", status: { leader: 4 } });
    // Stopped formations don't count.
    expect(formationOf(list, 7)).toBeNull();
    expect(formationOf(list, 9)).toBeNull();
  });

  it("names where a wingman went", () => {
    expect(leaveText({ reason: "joinedOther", leader: 4 })).toEqual({ key: "formation.leave.joinedOther", vars: { n: 4 } });
  });
});
