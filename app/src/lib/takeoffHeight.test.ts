// The height Takeoff offers: the app's for a multirotor, the plane's own TKOFF_ALT for a fixed-wing ArduPlane.
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FleetVehicle, Param, Telemetry, VehicleCommands, VehicleProfile } from "./core";
import { armFirstGo, changeMode, closeArmFirst, openArmFirst, takeoffOrArm } from "./armFirst";
import { useFleet } from "./fleet";
import { answer } from "./safety";
import { useApp } from "./store";
import { setTakeoffHeight, takeoffHeight } from "./takeoffHeight";
import table from "./vehicleCommands.fixture.json";

const commands = (cls: "plane" | "copter", vtol = "no") => table.find((r) => r.firmware === "ardupilot" && r.class === cls && r.vtol === vtol)!.commands as VehicleCommands;
const params = (alt: number) => ({ TKOFF_ALT: { name: "TKOFF_ALT", value: alt } }) as unknown as Record<string, Param>;

/** The active vehicle, disarmed, with its parameters loaded unless `own` is null. */
function active(cls: "plane" | "copter", own: number | null = null, sysid = 1, vtol = "no", armed = false) {
  useApp.setState({
    vehicleSeen: true,
    profile: { kind: { firmware: "ardupilot", class: cls, vtol }, commands: commands(cls, vtol), modes: [] } as unknown as VehicleProfile,
    t: { sysid, armed, mode: "MANUAL" } as Telemetry,
    params: own === null ? {} : params(own),
    paramsOf: own === null ? null : sysid,
  });
}
const fleet = (...vs: [number, "plane" | "copter"][]) => useFleet.setState({ vehicles: vs.map(([sysid, cls]) => ({ sysid, class: cls, commands: commands(cls) }) as FleetVehicle) });
const climbedTo = () => invoke.mock.calls.filter((c) => c[0] === "arm_and_takeoff" || c[0] === "takeoff").map((c) => (c[1] as { alt: number }).alt);

let id = 100; // A new system id per test: typed heights are kept per vehicle.
beforeEach(() => {
  id++;
  invoke.mockClear();
  closeArmFirst();
  useApp.getState().setSettings({ takeoffAlt: 10 });
  useFleet.setState({ vehicles: [] });
});

describe("takeoff height", () => {
  it("is the app's for a copter and a QuadPlane", () => {
    active("copter", null, id);
    expect(takeoffHeight()).toBe(10);
    active("plane", 60, id, "yes");
    expect(takeoffHeight()).toBe(10);
  });

  it("is the plane's own TKOFF_ALT for a fixed-wing plane, so taking off never lowers it to the app's 10 m", async () => {
    active("plane", 60, id);
    expect(takeoffHeight()).toBe(60);
    await takeoffOrArm();
    expect(await armFirstGo()).toBe(true);
    // The same when TAKEOFF is picked as a mode, and in the Takeoff button of an armed plane.
    await changeMode("TAKEOFF");
    expect(await armFirstGo()).toBe(true);
    active("plane", 60, id, "no", true);
    const p = takeoffOrArm();
    answer(true);
    await p;
    expect(climbedTo()).toEqual([60, 60, 60]);
  });

  it("is ArduPlane's default while the plane's parameters aren't here, or its value is no height", () => {
    active("plane", null, id);
    expect(takeoffHeight()).toBe(50);
    active("plane", 0, id);
    expect(takeoffHeight()).toBe(50);
  });

  it("typed for a plane: used for that plane, and the app's height stays", async () => {
    active("plane", 60, id);
    setTakeoffHeight(80);
    expect(takeoffHeight()).toBe(80);
    expect(useApp.getState().settings.takeoffAlt).toBe(10);
    await takeoffOrArm();
    await armFirstGo();
    expect(climbedTo()).toEqual([80]);
    // Set on the plane by hand afterwards: that counts again.
    active("plane", 70, id);
    expect(takeoffHeight()).toBe(70);
  });

  it("typed for a copter: the app's height", () => {
    active("copter", null, id);
    setTakeoffHeight(15);
    expect(useApp.getState().settings.takeoffAlt).toBe(15);
    expect(takeoffHeight()).toBe(15);
  });

  it("a height that was asked for is kept", async () => {
    active("plane", 60, id);
    openArmFirst({ intent: "takeoff", alt: 25 });
    await armFirstGo();
    expect(climbedTo()).toEqual([25]);
  });

  it("several vehicles: the highest of the planes' own, or the app's when there is a copter among them", () => {
    active("plane", 80, id);
    fleet([id, "plane"], [id + 1000, "plane"]);
    expect(takeoffHeight([id, id + 1000])).toBe(80);
    fleet([id, "plane"], [id + 1000, "copter"]);
    expect(takeoffHeight([id, id + 1000])).toBe(10);
  });
});
