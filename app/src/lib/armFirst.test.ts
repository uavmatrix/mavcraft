import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { Firmware, Telemetry, VehicleClass, VehicleCommands, VehicleProfile, Vtol } from "./core";
import { armFirstGo, armFirstOnlyMode, changeMode, closeArmFirst, missionOrArm, takeoffOrArm, useArmFirst } from "./armFirst";
import { answer, useConfirm } from "./safety";
import { useApp } from "./store";
import table from "./vehicleCommands.fixture.json";

function profile(firmware: Firmware, cls: VehicleClass, vtol: Vtol = "no"): VehicleProfile {
  const row = table.find((r) => r.firmware === firmware && r.class === cls && r.vtol === vtol)!;
  return { kind: { firmware, class: cls, vtol }, commands: row.commands as VehicleCommands, modes: row.modes.map((name, i) => ({ name, custom_mode: i })) };
}

function vehicle(p: VehicleProfile, armed = false, mode = "MANUAL") {
  useApp.setState({ vehicleSeen: true, profile: p, t: { sysid: 1, armed, mode } as Telemetry });
}

const sent = () => invoke.mock.calls.map((c) => c[0]).filter((c) => !String(c).startsWith("plugin:"));
const toasts = () => (useApp.getState() as unknown as { toasts: { kind: string; text: string }[] }).toasts;

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async () => undefined);
  closeArmFirst();
  useConfirm.setState({ pending: null });
  useApp.setState({ toasts: [] } as never);
});

describe("commands that need arming", () => {
  it("TAKEOFF on a disarmed plane asks to arm and take off instead of sending the mode", async () => {
    vehicle(profile("ardupilot", "plane"));
    expect(await changeMode("TAKEOFF")).toBe(false);
    expect(sent()).toEqual([]);
    expect(useArmFirst.getState().ask).toMatchObject({ intent: "takeoff", mode: "TAKEOFF", sysid: 1 });
    // The slide arms and takes off in one command.
    expect(await armFirstGo()).toBe(true);
    expect(sent()).toEqual(["arm_and_takeoff"]);
    expect(useArmFirst.getState().ask).toBeNull();
  });

  it("other modes, or an armed vehicle, change mode as before", async () => {
    vehicle(profile("ardupilot", "plane"));
    await changeMode("LOITER");
    expect(sent()).toEqual(["set_mode"]);
    invoke.mockClear();
    vehicle(profile("ardupilot", "plane"), true);
    const p = changeMode("TAKEOFF"); // armed: asks the usual armed-mode question
    answer(true);
    await p;
    expect(sent()).toEqual(["set_mode"]);
    expect(useArmFirst.getState().ask).toBeNull();
  });

  it("a refusal stays in the dialog in the vehicle's words", async () => {
    vehicle(profile("ardupilot", "copter"), false, "STABILIZE");
    await changeMode("AUTO");
    expect(useArmFirst.getState().ask?.intent).toBe("mission");
    invoke.mockImplementation(async (cmd) => {
      if (cmd === "arm_and_start_mission") throw { code: "rejected", detail: "PreArm: Battery 1 unhealthy" };
      return undefined;
    });
    expect(await armFirstGo()).toBe(false);
    const st = useArmFirst.getState();
    expect(st.ask).not.toBeNull();
    expect(st.busy).toBe(false);
    expect(st.error).toContain("PreArm: Battery 1 unhealthy");
  });

  it("Only switch mode sends the mode and says nothing will happen", async () => {
    vehicle(profile("px4", "copter"), false, "POSCTL");
    await changeMode("MISSION");
    expect(await armFirstOnlyMode()).toBe(true);
    expect(sent()).toEqual(["set_mode"]);
    expect(toasts().some((x) => x.kind === "warn" && /disarmed/.test(x.text))).toBe(true);
  });

  it("Takeoff and Start mission buttons ask first while disarmed", async () => {
    vehicle(profile("ardupilot", "copter"), false, "STABILIZE");
    expect(await takeoffOrArm(12)).toBe(false);
    expect(useArmFirst.getState().ask).toMatchObject({ intent: "takeoff", alt: 12 });
    closeArmFirst();
    expect(await missionOrArm()).toBe(false);
    expect(useArmFirst.getState().ask?.intent).toBe("mission");
    expect(sent()).toEqual([]);
  });
});

describe("helicopter takeoff", () => {
  it("doesn't offer arm and take off in one slide on a heli, and says why", async () => {
    const p = profile("ardupilot", "copter");
    vehicle({ ...p, kind: { ...p.kind, heli: true } });
    expect(await takeoffOrArm(10)).toBe(false);
    expect(useArmFirst.getState().ask).toBeNull();
    expect(sent()).toEqual([]);
    expect(toasts().at(-1)).toMatchObject({ kind: "warn" });
    expect(toasts().at(-1)?.text).toMatch(/interlock/);
  });

  it("still asks on a multicopter", async () => {
    vehicle(profile("ardupilot", "copter"));
    expect(await takeoffOrArm(10)).toBe(false);
    expect(useArmFirst.getState().ask).toMatchObject({ intent: "takeoff", alt: 10 });
  });
});
