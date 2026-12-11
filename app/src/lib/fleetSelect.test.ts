import { beforeEach, describe, expect, it, vi } from "vitest";

const setActive = vi.fn(async (_sysid: number) => undefined);
vi.mock("./core", () => ({ core: { setActive: (s: number) => setActive(s) }, inTauri: false, onCoreEvent: vi.fn(), subscribeFleet: vi.fn() }));
vi.mock("./actions", () => ({ run: async (p: Promise<unknown>) => (await p, null), errorText: (e: unknown) => String(e), loadProfile: vi.fn(), popAutopilot: vi.fn() }));

import { followsPick, pinHudTo, select, useFleet } from "./fleet";
import { useLogs } from "./logs";
import { useApp } from "./store";
import type { FleetVehicle } from "./core";

const veh = (sysid: number, active: boolean) => ({ sysid, active }) as unknown as FleetVehicle;

beforeEach(() => {
  setActive.mockClear();
  useFleet.getState().set({ vehicles: [veh(1, true), veh(2, false)], selection: [], switching: null, follow: null });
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

  it("not the active one, nor one already switching, nor during a replay", () => {
    expect(followsPick(1)).toBe(false);
    useFleet.getState().set({ switching: 2 });
    expect(followsPick(2)).toBe(false);
    useFleet.getState().set({ switching: null });
    useLogs.setState({ replay: {} } as never);
    expect(followsPick(2)).toBe(false);
  });

  it("Keep HUD on this vehicle makes it active and pins", async () => {
    await pinHudTo(2);
    expect(setActive).toHaveBeenCalledWith(2);
    expect(useApp.getState().settings.hudPinned).toBe(true);
  });
});
