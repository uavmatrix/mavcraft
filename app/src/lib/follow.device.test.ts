// The device's own location: only a position that is good enough to fly to reaches the core.
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => null as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { applySource, useDeviceError, useFollowPrefs } from "./follow";

let found: (p: unknown) => void;
let failed: (e: unknown) => void;
vi.stubGlobal("navigator", { geolocation: { watchPosition: (ok: typeof found, no: typeof failed) => ((found = ok), (failed = no), 1), clearWatch: () => {} } });

const at = (accuracy: number) => ({ coords: { latitude: 59.91, longitude: 10.75, altitude: null, accuracy, speed: null, heading: null } });
const sent = () => invoke.mock.calls.filter((c) => c[0] === "ground_push").length;

describe("the device's own location", () => {
  beforeEach(async () => {
    useFollowPrefs.getState().set({ source: "device" });
    await applySource();
    invoke.mockClear();
  });

  it("an approximate one is not used, and the page says so: follow-me would fly there", () => {
    found(at(2000));
    expect(sent()).toBe(0);
    expect(useDeviceError.getState().error).toBe("inaccurate");
  });

  it("a good one is used, and clears what was wrong before", () => {
    failed({ code: 2 });
    expect(useDeviceError.getState().error).toBe("unavailable");
    found(at(12));
    expect(sent()).toBe(1);
    expect(useDeviceError.getState().error).toBe(null);
  });
});
