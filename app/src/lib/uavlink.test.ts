import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {} }));

import { DEFAULT_SETTINGS, useApp } from "./store";
import { forgetDrone, rememberDrone } from "./uavlink";

const a = "a".repeat(64);
const b = "b".repeat(64);

describe("forgetting a drone", () => {
  it("also stops connecting to it on startup", () => {
    rememberDrone(a, "A");
    useApp.getState().setSettings({ lastLink: `uavlink:${a}`, recentLinks: [`uavlink:${a}`] });
    forgetDrone(a);
    const s = useApp.getState().settings;
    expect(s.lastLink).toBe(DEFAULT_SETTINGS.lastLink);
    expect(s.recentLinks).toEqual([]);
    expect(s.uavcastDrones.some((d) => d.id === a)).toBe(false);
  });

  it("leaves the startup link alone when it is another drone", () => {
    rememberDrone(a, "A");
    useApp.getState().setSettings({ lastLink: `uavlink:${b}` });
    forgetDrone(a);
    expect(useApp.getState().settings.lastLink).toBe(`uavlink:${b}`);
  });
});
