import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => {
  // The connection watcher in offline.ts starts with the app; keep it idle here.
  vi.stubGlobal("window", { addEventListener: () => {}, setInterval: () => 0, setTimeout, clearTimeout });
  return vi.fn(async (..._args: unknown[]): Promise<unknown> => null);
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), convertFileSrc: (p: string) => p, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("./core", async (orig) => ({ ...(await orig<typeof import("./core")>()), inTauri: true }));

import { groundElevation } from "./offline";
import { useApp } from "./store";

const asked = () => invoke.mock.calls.filter((c) => c[0] === "elevation_kartverket").length;

let clock = 1_800_000_000_000;

describe("ground height from Kartverket", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Past the wait left by an earlier test.
    vi.setSystemTime((clock += 600_000));
    // No terrain tiles either, so only Kartverket answers.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    useApp.setState((s) => ({ settings: { ...s.settings, elevationProvider: "kartverket" } }));
    invoke.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks again after a failure, but not for every point meanwhile", async () => {
    invoke.mockRejectedValue("offline");
    expect(await groundElevation(60, 10)).toBeNull();
    expect(await groundElevation(60.1, 10)).toBeNull();
    expect(asked()).toBe(1);
    invoke.mockResolvedValue(123);
    vi.setSystemTime(Date.now() + 31_000);
    expect(await groundElevation(60, 10)).toBe(123);
    expect(await groundElevation(60, 10)).toBe(123);
    expect(asked()).toBe(2);
  });

  it("remembers that a place has no height", async () => {
    invoke.mockResolvedValue(null);
    await groundElevation(10, 10);
    await groundElevation(10, 10);
    expect(asked()).toBe(1);
  });
});
