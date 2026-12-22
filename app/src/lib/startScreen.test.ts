import { afterEach, describe, expect, it } from "vitest";
import type { Telemetry } from "./core";
import { startShown, startStartScreen, useStart } from "./startScreen";
import { useApp } from "./store";

const s = { view: "fly" as const, connected: false, vehicleSeen: false, demo: false, settings: { startScreen: true } };

describe("startShown", () => {
  it("shows on Fly until a drone is heard", () => {
    expect(startShown(s, false, false)).toBe(true);
    expect(startShown({ ...s, connected: true }, false, false)).toBe(true);
    expect(startShown({ ...s, connected: true, vehicleSeen: true }, false, false)).toBe(false);
  });
  it("stays away from other pages, the demo, a replay, and when switched off or left", () => {
    expect(startShown({ ...s, view: "plan" }, false, false)).toBe(false);
    expect(startShown({ ...s, demo: true }, false, false)).toBe(false);
    expect(startShown(s, false, true)).toBe(false);
    expect(startShown(s, true, false)).toBe(false);
    expect(startShown({ ...s, settings: { startScreen: false } }, false, false)).toBe(false);
  });
});

describe("a link that closes", () => {
  afterEach(() => useStart.setState({ left: false }));
  it.each([true, false])("keeps the Fly view only for an armed drone (armed: %s)", (armed) => {
    const off = startStartScreen();
    useApp.setState({ connected: true, vehicleSeen: true, demo: false, t: { sysid: 1, armed } as Telemetry });
    useApp.setState({ connected: false, vehicleSeen: false, t: null });
    expect(useStart.getState().left).toBe(armed);
    off();
  });
});
