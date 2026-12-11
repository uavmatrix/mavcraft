import { beforeEach, describe, expect, it, vi } from "vitest";

const setActive = vi.fn(async (_sysid: number) => undefined);
vi.mock("./core", () => ({ core: { setActive: (s: number) => setActive(s) }, inTauri: false, onCoreEvent: vi.fn(), subscribeFleet: vi.fn() }));
vi.mock("./actions", () => ({ run: async (p: Promise<unknown>) => p.then(() => null, () => undefined), errorText: (e: unknown) => String(e), loadProfile: vi.fn(), popAutopilot: vi.fn() }));

import { activeNow, followsPick, makeActive, pinHudTo, resetActiveSwitch, select, useFleet } from "./fleet";
import { useLogs } from "./logs";
import { useApp } from "./store";
import type { FleetVehicle } from "./core";

const veh = (sysid: number, active: boolean) => ({ sysid, active }) as unknown as FleetVehicle;

beforeEach(() => {
  setActive.mockReset();
  setActive.mockImplementation(async () => undefined);
  resetActiveSwitch();
  useFleet.getState().set({ vehicles: [veh(1, true), veh(2, false), veh(3, false)], selection: [], switching: null, follow: null });
  useApp.getState().setSettings({ hudPinned: false });
  useLogs.setState({ replay: null } as never);
});

describe("picking a vehicle moves the HUD to it", () => {
  it("one click on another vehicle makes it active", () => {
    select(2, false);
    expect(useFleet.getState().selection).toEqual([2]);
    expect(setActive).toHaveBeenCalledWith(2);
  });

  it("adding to the selection (Shift/Ctrl) leaves the active vehicle", () => {
    select(2, true);
    expect(setActive).not.toHaveBeenCalled();
  });

  it("a second click (show the whole fleet) leaves the active vehicle", () => {
    useFleet.getState().set({ selection: [2] });
    select(2, false);
    expect(useFleet.getState().selection).toEqual([]);
    expect(setActive).not.toHaveBeenCalled();
  });

  it("a pinned HUD stays where it is", () => {
    useApp.getState().setSettings({ hudPinned: true });
    select(2, false);
    expect(useFleet.getState().selection).toEqual([2]);
    expect(setActive).not.toHaveBeenCalled();
  });

  it("not the active one, nor during a replay", () => {
    expect(followsPick(1)).toBe(false);
    useLogs.setState({ replay: {} } as never);
    expect(followsPick(2)).toBe(false);
  });

  it("Keep HUD on this vehicle makes it active and pins", async () => {
    await pinHudTo(2);
    expect(setActive).toHaveBeenCalledWith(2);
    expect(useApp.getState().settings.hudPinned).toBe(true);
  });

  it("clicking 2 then 1 during the first switch ends on 1", async () => {
    let finish!: () => void;
    setActive.mockImplementationOnce(() => new Promise<undefined>((r) => (finish = () => r(undefined))));
    const first = makeActive(2);
    await Promise.resolve();
    select(1, false); // the fleet list still says 1 is active
    finish();
    await first;
    expect(setActive.mock.calls.map((c) => c[0])).toEqual([2, 1]);
    expect(activeNow()).toBe(1);
  });

  it("a pick while pinning can't move the pinned HUD", async () => {
    let finish!: () => void;
    setActive.mockImplementationOnce(() => new Promise<undefined>((r) => (finish = () => r(undefined))));
    const pin = pinHudTo(2);
    select(3, false);
    finish();
    await pin;
    expect(setActive.mock.calls.map((c) => c[0])).toEqual([2]);
    expect(activeNow()).toBe(2);
    expect(useApp.getState().settings.hudPinned).toBe(true);
  });

  it("a failed pin switch unpins again", async () => {
    setActive.mockImplementationOnce(async () => {
      throw new Error("no");
    });
    await pinHudTo(2);
    expect(useApp.getState().settings.hudPinned).toBe(false);
  });
});
