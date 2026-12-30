import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => 1);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (c: string, a?: unknown) => invoke(c, a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { boardKeySoon } from "./boardKey";
import { dropBattPreset, finishBattPresets, keepBattPreset, keepFinishing, useBattPresets, type BattPreset } from "./batteryPreset";
import { useLogbook } from "./logbook";
import { useApp } from "./store";

const cube: BattPreset = { of: "fc:aa", pre: "BATT", monitor: 4, name: "Cube HV", writes: [["BATT_VOLT_MULT", 12.02], ["BATT_AMP_PERVLT", 39.877]] };
const p = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }])) as never;
/** The vehicle on id 1 is this board, with these parameters. */
const shown = (board: string | null, params: Record<string, number>, more: object = {}) => {
  useLogbook.setState({ view: { fleet: board ? { "1": board } : {}, asking: [], unsure: [], ...more } as never });
  useApp.setState({ t: { sysid: 1, armed: false } as never, paramsOf: 1, paramProgress: null, params: p(params) });
};
const written = () => invoke.mock.calls.filter(([c]) => c === "set_params").map(([, a]) => (a as { values: unknown }).values);
const whole = { BATT_MONITOR: 4, BATT_VOLT_MULT: 10.1, BATT_AMP_PERVLT: 17 };

describe("battery scales that wait for a reboot", () => {
  beforeEach(() => {
    invoke.mockClear();
    useBattPresets.setState({ list: [cube] });
  });

  it("are written once the vehicle has the parameters", async () => {
    shown("fc:aa", { BATT_MONITOR: 4 });
    await finishBattPresets();
    expect(written()).toEqual([]);
    shown("fc:aa", whole);
    await finishBattPresets();
    expect(written()).toEqual([cube.writes]);
    expect(useBattPresets.getState().list).toEqual([]);
  });

  it("never go to another flight controller with the same id, and wait for their own", async () => {
    shown("fc:bb", whole);
    await finishBattPresets();
    shown("sys:ardupilot/copter/1", whole);
    await finishBattPresets();
    shown("fc:aa", whole, { unsure: [1] });
    await finishBattPresets();
    expect(written()).toEqual([]);
    expect(useBattPresets.getState().list).toEqual([cube]);
  });

  it("wait while the vehicle hasn't said who it is, and while it is armed", async () => {
    shown("fc:aa", whole, { asking: [1] });
    expect(await finishBattPresets()).toBe("again");
    shown("fc:aa", whole);
    useApp.setState({ t: { sysid: 1, armed: true } as never });
    await finishBattPresets();
    expect(written()).toEqual([]);
  });

  it("are dropped when another monitor type was picked since", async () => {
    shown("fc:aa", { ...whole, BATT_MONITOR: 7 });
    await finishBattPresets();
    expect(written()).toEqual([]);
    expect(useBattPresets.getState().list).toEqual([]);
  });

  it("keep waiting when the write fails", async () => {
    shown("fc:aa", whole);
    invoke.mockImplementation(async (c) => {
      if (c === "set_params") throw new Error("no answer");
      return 1;
    });
    await finishBattPresets();
    expect(useBattPresets.getState().list).toEqual([cube]);
    invoke.mockImplementation(async () => 1);
    await finishBattPresets();
    expect(useBattPresets.getState().list).toEqual([]);
  });

  it("are tried again until the vehicle has said who it is, also when a second look starts meanwhile", async () => {
    vi.useFakeTimers();
    try {
      shown("fc:aa", whole, { asking: [1] });
      const stopFirst = keepFinishing();
      const stop = keepFinishing();
      stopFirst();
      await vi.advanceTimersByTimeAsync(1200);
      expect(written()).toEqual([]);
      shown("fc:aa", whole);
      await vi.advanceTimersByTimeAsync(600);
      expect(written()).toEqual([cube.writes]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("wait for the vehicle's serial when a sensor is picked, but not forever", async () => {
    vi.useFakeTimers();
    try {
      shown("fc:aa", whole, { asking: [1] });
      const soon = boardKeySoon(1);
      const never = boardKeySoon(1, 1);
      await vi.advanceTimersByTimeAsync(600);
      expect(await never).toBeNull();
      shown("fc:aa", whole);
      await vi.advanceTimersByTimeAsync(600);
      expect(await soon).toBe("fc:aa");
    } finally {
      vi.useRealTimers();
    }
  });

  it("give way to a later pick for the same monitor", () => {
    keepBattPreset({ ...cube, name: "Holybro" });
    keepBattPreset({ ...cube, pre: "BATT2" });
    expect(useBattPresets.getState().list.map((x) => [x.pre, x.name])).toEqual([["BATT", "Holybro"], ["BATT2", "Cube HV"]]);
    dropBattPreset("fc:aa", "BATT");
    expect(useBattPresets.getState().list.map((x) => x.pre)).toEqual(["BATT2"]);
  });
});
