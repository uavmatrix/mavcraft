import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { clearCompassCal, noteCompassCal, noteCompassOrder, resetCompassCal, setCompassRebooting, stillWaiting, useCompassCalReboot, watchCompassReboots } from "./compassReboot";
import type { FleetVehicle } from "./core";
import { useFleet } from "./fleet";
import { rebootSent } from "./rebootWatch";
import { useApp } from "./store";

const v = (sysid: number, armed = false, health: FleetVehicle["health"] = "ok") => ({ sysid, armed, health }) as FleetVehicle;
const waiting = () => useCompassCalReboot.getState().sysids;

watchCompassReboots();

describe("a compass calibration waits for a reboot", () => {
  beforeEach(() => {
    useFleet.setState({ vehicles: [v(1), v(2)] });
    useApp.setState({ t: { sysid: 1 } as never });
    resetCompassCal();
    noteCompassCal(1);
    noteCompassCal(2);
  });

  it("ends for the vehicle that took the reboot, not when it refused", async () => {
    rebootSent(Promise.reject(new Error("armed")));
    await Promise.resolve();
    expect(waiting()).toEqual([1, 2]);
    rebootSent(Promise.resolve());
    await Promise.resolve();
    expect(waiting()).toEqual([2]);
  });

  it("ends when the vehicle armed or was away, as it may have been restarted by hand", () => {
    expect(stillWaiting([1, 2, 3, 4], [v(1), v(2, true), v(3, false, "lost"), v(5)], [v(4)])).toEqual([1]);
    // A window that just opened hasn't heard the vehicle yet.
    expect(stillWaiting([1], [], [])).toEqual([1]);
    useFleet.setState({ vehicles: [v(1, false, "stale"), v(2, true)] });
    expect(waiting()).toEqual([1]);
  });

  it("goes on for the vehicle in use while a motor test makes it read armed, or its link is silent", () => {
    useFleet.setState({ vehicles: [v(1, true), v(2)] });
    expect(waiting()).toEqual([1, 2]);
    useFleet.setState({ vehicles: [v(1, false, "lost"), v(2)] });
    expect(waiting()).toEqual([1, 2]);
    // The core saw it start again.
    clearCompassCal(1);
    expect(waiting()).toEqual([2]);
    // Its link was closed: nothing tells a restart any more.
    noteCompassCal(1);
    useFleet.setState({ vehicles: [v(2)] });
    expect(waiting()).toEqual([2]);
  });

  it("is known to every window, and gone in the next session", () => {
    const mem = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) });
    noteCompassCal(3);
    expect(JSON.parse(localStorage.getItem("mavcraft.compassCalReboot")!)).toEqual([1, 2, 3]);
    resetCompassCal();
    expect(waiting()).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("runs one reboot per vehicle", () => {
    setCompassRebooting(1, true);
    setCompassRebooting(1, true);
    expect(useCompassCalReboot.getState().rebooting).toEqual([1]);
    setCompassRebooting(1, false);
    expect(useCompassCalReboot.getState().rebooting).toEqual([]);
  });

  describe("and so does a saved priority order", () => {
    const orders = () => useCompassCalReboot.getState().orders;
    beforeEach(() => {
      noteCompassOrder(1);
      noteCompassOrder(2);
    });

    it("ends with a reboot sent from any page, or a restart nobody sent", async () => {
      rebootSent(Promise.reject(new Error("armed")));
      await Promise.resolve();
      expect(orders()).toEqual([1, 2]);
      rebootSent(Promise.resolve());
      await Promise.resolve();
      expect(orders()).toEqual([2]);
      clearCompassCal(2);
      expect(orders()).toEqual([]);
    });

    it("ends when another vehicle was away, not when one armed or the one in use lost its link", () => {
      useFleet.setState({ vehicles: [v(1, false, "lost"), v(2, true)] });
      expect(orders()).toEqual([1, 2]);
      useFleet.setState({ vehicles: [v(1), v(2, false, "lost")] });
      expect(orders()).toEqual([1]);
    });

    it("is gone in the next session", () => {
      resetCompassCal();
      expect(orders()).toEqual([]);
    });
  });
});
