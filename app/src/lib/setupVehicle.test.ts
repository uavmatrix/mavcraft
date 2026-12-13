import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FleetVehicle, Telemetry } from "./core";
import { core } from "./core";
import { errorText } from "./actions";
import { resetActiveSwitch, useFleet } from "./fleet";
import { answer, useConfirm } from "./safety";
import { useApp } from "./store";
import { useCal } from "./calibration";
import { beginOnVehicle, burstOnVehicle, holdVehicle, releaseVehicle, resetHolds, shownSysid, useHold } from "./setupVehicle";

function fleet(active: number, ids = [1, 2]) {
  useFleet.setState({ vehicles: ids.map((sysid) => ({ sysid, active: sysid === active, class: "copter", firmware: "ardupilot", mav_type: 2, vtol: "no", link: `udpin:0.0.0.0:${14549 + sysid}`, armed: false }) as FleetVehicle) });
  useApp.setState({ t: { sysid: active } as Telemetry });
}

const calls = (cmd: string) => invoke.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1] as Record<string, unknown>);
const toasts = () => (useApp.getState() as unknown as { toasts: { kind: string; text: string }[] }).toasts;

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
  invoke.mockImplementation(async () => undefined);
  resetActiveSwitch();
  resetHolds();
  useConfirm.setState({ pending: null });
  useApp.setState({ toasts: [] } as never);
  useCal.setState({ accel: { status: "idle", pos: 0, confirmed: 0 } });
});
afterEach(() => vi.useRealTimers());

describe("which drone a write is for", () => {
  it("every vehicle-changing command carries the drone the window shows", async () => {
    fleet(2);
    expect(shownSysid()).toBe(2);
    await core.setParam("RTL_ALT", 1500);
    await core.accelCalNext(3);
    await core.motorTest(1, 5, 1, 1);
    expect(calls("set_param")[0]).toMatchObject({ name: "RTL_ALT", value: 1500, expect: 2 });
    expect(calls("accel_cal_next")[0]).toMatchObject({ pos: 3, expect: 2 });
    expect(calls("motor_test")[0]).toMatchObject({ expect: 2 });
    // Reads and fleet commands don't.
    await core.refreshParams();
    expect(calls("refresh_params")[0]).toBeUndefined();
  });

  it("says which drone a refused write was meant for", () => {
    fleet(1);
    expect(errorText({ code: "wrong_vehicle", detail: "2" })).toContain("Copter 2");
    expect(errorText({ code: "active_locked", detail: '[1,"accel"]' })).toContain("accelerometer calibration");
  });
});

describe("starting a calibration", () => {
  it("asks first with two drones, naming the drone, then holds it", async () => {
    fleet(2);
    const go = beginOnVehicle("accel");
    await vi.advanceTimersByTimeAsync(0);
    const q = useConfirm.getState().pending!;
    expect(q).toMatchObject({ key: "onVehicle", vehicle: 2, vars: { name: "Copter 2", id: 2 } });
    answer(true);
    expect(await go).toBe(true);
    expect(calls("lock_active")[0]).toEqual({ sysid: 2, what: "accel" });
    expect(useHold.getState().held).toEqual({ sysid: 2, kinds: ["accel"] });
    // Renewed while it runs.
    await vi.advanceTimersByTimeAsync(4100);
    expect(calls("lock_active").length).toBe(3);
    // Done: let go.
    releaseVehicle("accel");
    expect(calls("unlock_active")[0]).toEqual({ sysid: 2 });
    expect(useHold.getState().held).toBeNull();
  });

  it("doesn't ask with one drone", async () => {
    fleet(1, [1]);
    expect(await beginOnVehicle("compass")).toBe(true);
    expect(useConfirm.getState().pending).toBeNull();
    expect(calls("lock_active")[0]).toEqual({ sysid: 1, what: "compass" });
  });

  it("starts nothing when cancelled", async () => {
    fleet(1);
    const go = beginOnVehicle("accel");
    await vi.advanceTimersByTimeAsync(0);
    answer(false);
    expect(await go).toBe(false);
    expect(calls("lock_active")).toEqual([]);
  });

  it("starts nothing when the drone changed while asking", async () => {
    fleet(1);
    const go = beginOnVehicle("accel");
    await vi.advanceTimersByTimeAsync(0);
    fleet(2);
    answer(true);
    expect(await go).toBe(false);
    expect(calls("lock_active")).toEqual([]);
  });

  it("stops here when the held drone drops off", async () => {
    fleet(1);
    const go = beginOnVehicle("accel");
    await vi.advanceTimersByTimeAsync(0);
    answer(true);
    await go;
    useCal.setState({ accel: { status: "running", pos: 3, confirmed: 2 } });
    invoke.mockImplementation(async (cmd) => {
      if (cmd === "lock_active") throw { code: "wrong_vehicle", detail: "1" };
      return undefined;
    });
    await vi.advanceTimersByTimeAsync(2100);
    expect(useCal.getState().accel.status).toBe("idle");
    expect(useHold.getState().lost).toMatchObject({ sysid: 1, kind: "accel" });
    expect(toasts().some((t) => t.text.includes("dropped off"))).toBe(true);
    // Nothing more is renewed or sent for it.
    const n = invoke.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(invoke.mock.calls.length).toBe(n);
  });

  it("can't hold when the core refuses (another window holds another drone)", async () => {
    fleet(1, [1]);
    invoke.mockImplementation(async (cmd) => {
      if (cmd === "lock_active") throw { code: "active_locked", detail: '[2,"motorTest"]' };
      return undefined;
    });
    expect(await holdVehicle("accel")).toBe(false);
    expect(toasts()[0].text).toContain("motor test");
  });

  it("motor tests ask once, then hold until idle", async () => {
    fleet(1);
    const a = burstOnVehicle("motorTest", 30000);
    await vi.advanceTimersByTimeAsync(0);
    expect(useConfirm.getState().pending?.danger).toBe(true);
    answer(true);
    expect(await a).toBe(true);
    // Next bursts don't ask again.
    expect(await burstOnVehicle("motorTest", 30000)).toBe(true);
    expect(useConfirm.getState().pending).toBeNull();
    await vi.advanceTimersByTimeAsync(30100);
    expect(useHold.getState().held).toBeNull();
  });
});
