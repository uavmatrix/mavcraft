import { beforeEach, describe, expect, it } from "vitest";
import { dismissHiddenHint, endHiddenHint, HINT_TIMES, startHiddenHint, useHiddenHint, useHintSeen } from "./hiddenHint";
import { setMinimized } from "./video";

const box = { x: 60, y: 50, w: 380, h: 250 };

describe("the note when a view is minimized", () => {
  beforeEach(() => {
    endHiddenHint();
    useHintSeen.getState().reset();
  });

  it("shows the first few times, then only the slide is left", () => {
    for (let i = 0; i < HINT_TIMES; i++) {
      startHiddenHint("mainPanel", box);
      expect(useHiddenHint.getState()).toMatchObject({ id: "mainPanel", note: true });
      endHiddenHint();
    }
    startHiddenHint("mainPanel", box);
    expect(useHiddenHint.getState()).toMatchObject({ id: "mainPanel", from: box, note: false });
  });

  it("never comes back after Got it", () => {
    startHiddenHint("telemetry", box);
    dismissHiddenHint();
    expect(useHiddenHint.getState().id).toBeNull();
    startHiddenHint("telemetry", box);
    expect(useHiddenHint.getState().note).toBe(false);
  });

  it("goes when that view is put back, not when another one is", () => {
    startHiddenHint("mainPanel", box);
    setMinimized("telemetry", false);
    expect(useHiddenHint.getState().id).toBe("mainPanel");
    setMinimized("mainPanel", false);
    expect(useHiddenHint.getState().id).toBeNull();
  });

  it("isn't spent on a view that isn't on screen", () => {
    startHiddenHint("mainPanel", null);
    expect(useHiddenHint.getState().id).toBeNull();
    expect(useHintSeen.getState().seen).toBe(0);
  });
});
