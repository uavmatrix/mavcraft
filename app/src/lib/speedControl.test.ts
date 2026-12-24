import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => 1 as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FleetVehicle, VehicleCommands } from "./core";
import { useFleet } from "./fleet";
import { answer, useConfirm } from "./safety";
import { changeShownSpeed, changeSpeed } from "./speedControl";
import { live, useApp } from "./store";
import table from "./vehicleCommands.fixture.json";

const copter = table.find((r) => r.firmware === "ardupilot" && r.class === "copter")!.commands as VehicleCommands;
const veh = (sysid: number, p: Partial<FleetVehicle>): FleetVehicle =>
  ({ sysid, firmware: "ardupilot", class: "copter", vtol: "no", commands: copter, mode: "GUIDED", armed: true, groundspeed: 10, health: "ok", age_ms: 0, ...p }) as FleetVehicle;
const sent = () => invoke.mock.calls.filter((c) => c[0] === "fleet_run").map((c) => c[1]);

beforeEach(() => {
  invoke.mockClear();
  useConfirm.setState({ pending: null });
  useApp.setState({ toasts: [] } as never);
  live.t = null as never;
});

describe("changeSpeed", () => {
  it("asks when any selected armed vehicle would jump, not only the active one", async () => {
    useFleet.setState({ vehicles: [veh(1, { active: true, groundspeed: 20 }), veh(2, { groundspeed: 1 })], selection: [1, 2] } as never);
    const p = changeSpeed(8);
    await vi.waitFor(() => expect(useConfirm.getState().pending?.key).toBe("speedJump"));
    answer(true);
    expect(await p).toBe(true);
    expect(sent()).toEqual([{ action: { kind: "changeSpeed", speed: 8 }, targets: [1, 2] }]);
  });

  it("sends at once to the vehicles fixed before the question", async () => {
    useFleet.setState({ vehicles: [veh(1, { active: true, groundspeed: 6 })], selection: [] } as never);
    expect(await changeSpeed(8)).toBe(true);
    expect(useConfirm.getState().pending).toBeNull();
    expect(sent()).toEqual([{ action: { kind: "changeSpeed", speed: 8 }, targets: [1] }]);
  });

  it("sends nothing to a disarmed vehicle or a bad speed", async () => {
    useFleet.setState({ vehicles: [veh(1, { active: true, armed: false })], selection: [] } as never);
    expect(await changeSpeed(8)).toBe(false);
    useFleet.setState({ vehicles: [veh(1, { active: true })], selection: [] } as never);
    expect(await changeSpeed(0)).toBe(false);
    expect(sent()).toEqual([]);
  });

  it("goes to the vehicle the drawer shows while the HUD is kept on it and another is selected", async () => {
    useFleet.setState({ vehicles: [veh(1, { active: true }), veh(2, {})], selection: [2], hudPinned: true } as never);
    useApp.setState({ t: { sysid: 1 } } as never);
    expect(await changeShownSpeed(8)).toBe(true);
    expect(sent()).toEqual([{ action: { kind: "changeSpeed", speed: 8 }, targets: [1] }]);
    useApp.setState({ t: null } as never);
    expect(await changeShownSpeed(8)).toBe(false);
  });
});
