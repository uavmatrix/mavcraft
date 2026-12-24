import { afterEach, describe, expect, it } from "vitest";
import type { Telemetry } from "./core";
import { goHome, startShown, startStartScreen, useStart } from "./startScreen";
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

describe("the logo on phones and tablets", () => {
  const shown = () => startShown(useApp.getState(), useStart.getState().left, false);
  afterEach(() => useApp.setState({ connected: false, vehicleSeen: false, view: "fly" }));
  it("opens the Start screen from anywhere, with the drawers closed", async () => {
    useStart.setState({ left: true });
    useApp.setState({ view: "plan", drawer: "map", appDrawer: "app" });
    await goHome();
    expect(shown()).toBe(true);
    expect(useApp.getState()).toMatchObject({ drawer: null, appDrawer: null });
  });
  it("opens the Fly view while a drone is connected, and keeps the link", async () => {
    useApp.setState({ view: "setup", connected: true, vehicleSeen: true });
    await goHome();
    expect(useApp.getState()).toMatchObject({ view: "fly", connected: true, vehicleSeen: true });
    expect(shown()).toBe(false);
  });
});
