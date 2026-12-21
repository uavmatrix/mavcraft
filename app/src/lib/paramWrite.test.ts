import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FleetVehicle, Telemetry } from "./core";
import { useFleet } from "./fleet";
import { useApp, vehicleSwitches } from "./store";
import { writeFileValues } from "./paramWrite";

function show(active: number) {
  useFleet.setState({ vehicles: [1, 2].map((sysid) => ({ sysid, active: sysid === active }) as FleetVehicle) });
  useApp.setState({ t: { sysid: active } as Telemetry });
}

const LIST = ["A", "B", "C"].map((name, value) => ({ name, value }));
const opts = { switches: 0, valid: () => true, stopped: () => false, onProgress: () => {} };
const sent = () => invoke.mock.calls.filter((c) => c[0] === "set_param").map((c) => c[1]);

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async () => undefined);
  show(1);
  vehicleSwitches.n = 0;
});

describe("writing a parameter file", () => {
  it("names the drone it is for on every write", async () => {
    expect(await writeFileValues(LIST, 1, opts)).toEqual({ ok: ["A", "B", "C"], failed: [] });
    expect(sent()).toEqual(LIST.map((w) => ({ ...w, expect: 1 })));
  });
  it("sends nothing to another drone that becomes active midway", async () => {
    invoke.mockImplementation(async () => void show(2));
    expect(await writeFileValues(LIST, 1, opts)).toEqual({ ok: ["A"], failed: ["B", "C"] });
    expect(sent()).toEqual([{ name: "A", value: 0, expect: 1 }]);
  });
  it("does not carry on when the first drone is shown again", async () => {
    invoke.mockImplementationOnce(async () => void (vehicleSwitches.n += 2));
    expect(await writeFileValues(LIST, 1, opts)).toEqual({ ok: ["A"], failed: ["B", "C"] });
    expect(sent()).toHaveLength(1);
  });
  it("leaves out refused and invalid values, and stops when asked", async () => {
    invoke.mockImplementation(async (_c, a) => {
      if ((a as { name: string }).name === "A") throw { code: "rejected" };
    });
    const done: number[] = [];
    expect(await writeFileValues(LIST, 1, { ...opts, valid: (w) => w.name !== "B", onProgress: (n) => done.push(n) })).toEqual({ ok: ["C"], failed: ["A", "B"] });
    expect(done).toEqual([1, 2, 3]);
    expect(await writeFileValues(LIST, 1, { ...opts, stopped: () => true })).toEqual({ ok: [], failed: [] });
  });
});
