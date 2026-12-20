import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FleetVehicle } from "./core";
import { withActive } from "./fleet";
import { paramsWait, type WaitInput } from "./vehicleLoading";

const base: WaitInput = { vehicles: 2, switching: null, shown: 2, paramsOf: 2, progress: null, dismissed: null, stalled: false };
const w = (p: Partial<WaitInput>) => paramsWait({ ...base, ...p });

describe("waiting for the named drone's parameters", () => {
  it("shows the pages when the parameters are the named drone's", () => {
    expect(w({})).toEqual({ kind: "ready" });
  });

  it("never shows another drone's parameters under this one's name", () => {
    expect(w({ paramsOf: 1 })).toEqual({ kind: "loading", sysid: 2, received: 0, total: 0 });
    expect(w({ paramsOf: null, progress: { received: 300, total: 1200 } })).toEqual({ kind: "loading", sysid: 2, received: 300, total: 1200 });
  });

  it("names the drone being switched to, before the core says it switched", () => {
    expect(w({ switching: 3, shown: 2, paramsOf: 2 })).toMatchObject({ kind: "loading", sysid: 3 });
  });

  it("one drone: shows the loading card while its parameters download", () => {
    expect(w({ vehicles: 1, paramsOf: null })).toEqual({ kind: "ready" });
    expect(w({ vehicles: 1, paramsOf: null, progress: { received: 120, total: 950 } })).toEqual({ kind: "loading", sysid: 2, received: 120, total: 950 });
    expect(w({ vehicles: 1, paramsOf: null, progress: { received: 120, total: 950 }, stalled: true })).toMatchObject({ kind: "stalled", sysid: 2 });
    expect(w({ vehicles: 1, paramsOf: null, progress: { received: 120, total: 950 }, dismissed: 2 })).toEqual({ kind: "ready" });
    // A refresh of the list it already has keeps the page.
    expect(w({ vehicles: 1, paramsOf: 2, progress: { received: 10, total: 950 } })).toEqual({ kind: "ready" });
  });

  it("offers Retry when nothing arrives, and Show anyway for that drone only", () => {
    expect(w({ paramsOf: null, stalled: true })).toMatchObject({ kind: "stalled", sysid: 2 });
    expect(w({ paramsOf: null, dismissed: 2 })).toEqual({ kind: "ready" });
    expect(w({ shown: 3, paramsOf: null, dismissed: 2 })).toMatchObject({ kind: "loading", sysid: 3 });
  });
});

describe("naming the drone the core switched to", () => {
  const v = (sysid: number, active: boolean) => ({ sysid, active }) as FleetVehicle;
  it("marks only the new drone active, keeping the list when it already says so", () => {
    const old = [v(1, true), v(2, false)];
    expect(withActive(old, 2).map((x) => [x.sysid, x.active])).toEqual([[1, false], [2, true]]);
    const now = [v(1, false), v(2, true)];
    expect(withActive(now, 2)).toBe(now);
    // A drone no longer in the list: leave it as it is.
    expect(withActive(old, 9)).toBe(old);
  });
});
