import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false }));

import { applyMissionShare, missionNow } from "./missionShare";
import { useApp } from "./store";
import { useGeo } from "./geofence";
import type { MissionItem } from "./core";

const wp = (seq: number): MissionItem => ({ seq, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 59.9 + seq / 1000, y: 10.7, z: 30 });

describe("the plan in pop-out windows", () => {
  beforeEach(() => {
    useApp.setState({ mission: [] });
    useGeo.getState().set({ zones: [], rally: [] });
  });

  it("sends the plan, fence and rally points as they are now", () => {
    useApp.setState({ mission: [wp(0), wp(1)] });
    useGeo.getState().set({ rally: [{ lat: 59.9, lon: 10.71, alt: 30 }] });
    const now = missionNow();
    expect(now.mission).toHaveLength(2);
    expect(now.rally).toHaveLength(1);
    expect(now.zones).toEqual([]);
  });

  it("takes the mission, and leaves it alone when only the fence changes", () => {
    applyMissionShare({ mission: [wp(0), wp(1), wp(2)] });
    expect(useApp.getState().mission).toHaveLength(3);
    const zone = { kind: "circle" as const, inclusion: true, points: [{ lat: 59.9, lon: 10.7 }], radius: 100 };
    applyMissionShare({ zones: [zone] });
    expect(useGeo.getState().zones).toEqual([zone]);
    expect(useApp.getState().mission).toHaveLength(3);
  });

  it("ignores a payload that isn't a plan", () => {
    applyMissionShare({ mission: [wp(0)] });
    applyMissionShare(null as never);
    applyMissionShare({ mission: "x" as never });
    expect(useApp.getState().mission).toHaveLength(1);
  });
});

describe("switching the active vehicle", () => {
  it("never clears a pop-out's plan (the main window sends the cleared or kept one)", async () => {
    const { keepPlanOnSwitch } = await import("./fleet");
    expect(keepPlanOnSwitch(false, true)).toBe(true);
    expect(keepPlanOnSwitch(true, true)).toBe(true);
    expect(keepPlanOnSwitch(true, false)).toBe(true);
    expect(keepPlanOnSwitch(false, false)).toBe(false);
  });
});
