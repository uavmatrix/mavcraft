import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FleetVehicle, Telemetry, VehicleCommands, VehicleProfile } from "./core";
import { armFirstFor, armFirstGo, closeArmFirst, useArmFirst } from "./armFirst";
import { openPreview, resetActiveSwitch, useFleet } from "./fleet";
import { joyArmIntent } from "./joystick";
import { useApp } from "./store";
import table from "./vehicleCommands.fixture.json";

// "Needs arming first" must look the same wherever a command comes from:
// the Vehicle drawer, the vehicle's right-click menu, the Fleet panel, Ctrl+K,
// action buttons and joystick buttons. This file checks the shared path and
// sweeps the UI so a new entry point can't skip it.

const sources = import.meta.glob(["../**/*.ts", "../**/*.tsx", "!../**/*.test.ts", "!../**/*.test.tsx", "!./core.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

/** Direct mode / takeoff / mission commands, allowed only behind the shared check. */
const DIRECT = /\bcore\.(setMode|takeoff|startMission)\(/;
const ALLOWED: Record<string, string> = {
  "./armFirst.ts": "the shared path itself (changeMode, takeoffOrArm, missionOrArm)",
  "./buttonSend.ts": "sendOne asks first for takeoff, mission and modes that wait for arming",
  "../components/VehicleActions.tsx": "armed-only buttons; disarmed ones call takeoffOrArm / missionOrArm",
};

const cmds = (cls: string): VehicleCommands => table.find((r) => r.firmware === "ardupilot" && r.class === cls && r.vtol === "no")!.commands as VehicleCommands;

function fleetVehicle(sysid: number, cls: "plane" | "copter", armed = false): FleetVehicle {
  return { sysid, compid: 1, firmware: "ardupilot", class: cls, vtol: "no", commands: cmds(cls), armed, active: false, mode: "MANUAL" } as unknown as FleetVehicle;
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async () => undefined);
  closeArmFirst();
  resetActiveSwitch();
  useFleet.setState({ vehicles: [], dialog: null, menu: null, jobs: {} });
  // Vehicle 1 is active (a copter); vehicle 2 is another fleet vehicle (a plane).
  const profile = { kind: { firmware: "ardupilot", class: "copter", vtol: "no" }, commands: cmds("copter"), modes: [] } as unknown as VehicleProfile;
  useApp.setState({ vehicleSeen: true, profile, t: { sysid: 1, armed: false, mode: "STABILIZE" } as Telemetry });
});

describe("every entry point uses the shared arm-first path", () => {
  it("no direct mode/takeoff/mission command outside the shared path", () => {
    const bad: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      if (ALLOWED[file]) continue;
      for (const l of text.split("\n")) if (DIRECT.test(l)) bad.push(`${file}: ${l.trim()}`);
    }
    expect(bad).toEqual([]);
  });

  it("the allowed files still use the direct commands (else drop them from the list)", () => {
    for (const file of Object.keys(ALLOWED)) expect(DIRECT.test(sources[file] ?? ""), file).toBe(true);
  });
});

describe("vehicle right-click menu and Fleet panel", () => {
  it("TAKEOFF for one disarmed fleet vehicle opens the dialog instead of a preview", () => {
    useFleet.setState({ vehicles: [fleetVehicle(1, "copter"), fleetVehicle(2, "plane")] });
    openPreview("mode", [2], { mode: "TAKEOFF" }, "menu");
    expect(useFleet.getState().dialog).toBeNull();
    expect(useArmFirst.getState()).toMatchObject({ ask: { intent: "takeoff", mode: "TAKEOFF", sysid: 2 }, forActive: false });
  });

  it("AUTO on the active disarmed copter asks to arm and start the mission", () => {
    useFleet.setState({ vehicles: [fleetVehicle(1, "copter"), fleetVehicle(2, "plane")] });
    openPreview("mode", [1], { mode: "AUTO" }, "menu");
    expect(useArmFirst.getState()).toMatchObject({ ask: { intent: "mission", mode: "AUTO", sysid: 1 }, forActive: true });
  });

  it("other modes, armed vehicles and groups keep the preview", () => {
    useFleet.setState({ vehicles: [fleetVehicle(1, "copter"), fleetVehicle(2, "plane", true), fleetVehicle(3, "plane")] });
    expect(armFirstFor("mode", 3, "LOITER")).toBeNull();
    expect(armFirstFor("mode", 2, "TAKEOFF")).toBeNull();
    expect(armFirstFor("takeoff", 1)).toBe("takeoff");
    expect(armFirstFor("startMission", 3)).toBe("mission");
    openPreview("mode", [2, 3], { mode: "TAKEOFF" });
    expect(useArmFirst.getState().ask).toBeNull();
    expect(useFleet.getState().dialog).toMatchObject({ kind: "preview", action: "mode" });
  });

  it("the slide for another fleet vehicle makes it active, then arms and takes off in one command", async () => {
    useFleet.setState({ vehicles: [fleetVehicle(1, "copter"), fleetVehicle(2, "plane")] });
    const plane = { kind: { firmware: "ardupilot", class: "plane", vtol: "no" }, commands: cmds("plane"), modes: [] } as unknown as VehicleProfile;
    invoke.mockImplementation(async (cmd: unknown) => {
      // The core switches; the app's telemetry follows a moment later.
      if (cmd === "set_active") setTimeout(() => useApp.setState({ profile: plane, t: { sysid: 2, armed: false, mode: "MANUAL" } as Telemetry }), 20);
      return null;
    });
    openPreview("mode", [2], { mode: "TAKEOFF" }, "menu");
    expect(await armFirstGo()).toBe(true);
    const cmdsSent = invoke.mock.calls.map((c) => c[0]).filter((c) => !String(c).startsWith("plugin:"));
    // Just made active, the plane's parameters aren't here yet: its takeoff height is read before the one command.
    expect(cmdsSent).toEqual(["set_active", "read_params", "arm_and_takeoff"]);
    expect(useArmFirst.getState().ask).toBeNull();
  });

  it("if the switch doesn't happen nothing is sent and the dialog says why", async () => {
    useFleet.setState({ vehicles: [fleetVehicle(1, "copter"), fleetVehicle(3, "plane")] });
    invoke.mockImplementation(async (cmd: unknown) => {
      if (cmd === "set_active") throw { code: "unknown_vehicle" };
      return null;
    });
    openPreview("mode", [3], { mode: "TAKEOFF" }, "menu");
    expect(await armFirstGo()).toBe(false);
    expect(invoke.mock.calls.map((c) => c[0])).not.toContain("arm_and_takeoff");
    expect(useArmFirst.getState().error).toBeTruthy();
  });
});

describe("joystick buttons", () => {
  const plane = cmds("plane");
  it("asks after TAKEOFF / AUTO / Start mission on a disarmed vehicle", () => {
    expect(joyArmIntent({ type: "mode", mode: "TAKEOFF" }, true, null, plane, false)).toBe("takeoff");
    expect(joyArmIntent({ type: "mode", mode: "AUTO" }, true, null, plane, false)).toBe("mission");
    expect(joyArmIntent({ type: "start_mission" }, true, null, plane, false)).toBe("mission");
    expect(joyArmIntent({ type: "start_mission" }, false, "not_armed", plane, false)).toBe("mission");
    // The engine holds these back while disarmed and answers not_armed.
    expect(joyArmIntent({ type: "mode", mode: "AUTO" }, false, "not_armed", plane, false)).toBe("mission");
  });
  it("not when armed, refused, or another mode", () => {
    expect(joyArmIntent({ type: "mode", mode: "TAKEOFF" }, true, null, plane, true)).toBeNull();
    expect(joyArmIntent({ type: "mode", mode: "TAKEOFF" }, false, "rejected", plane, false)).toBeNull();
    expect(joyArmIntent({ type: "mode", mode: "FBWA" }, true, null, plane, false)).toBeNull();
  });
});
