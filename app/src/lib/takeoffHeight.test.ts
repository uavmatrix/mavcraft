// The height Takeoff offers: the app's for a multirotor, the plane's own TKOFF_ALT for a fixed-wing ArduPlane.
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FleetVehicle, Param, Telemetry, VehicleCommands, VehicleProfile } from "./core";
import { armFirstGo, changeMode, closeArmFirst, openArmFirst, takeoffOrArm, useArmFirst } from "./armFirst";
import { useFleet } from "./fleet";
import { planAction } from "./fleetPlan";
import { answer } from "./safety";
import { useApp } from "./store";
import { planesOf, setTakeoffHeight, takeoffHeight } from "./takeoffHeight";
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
const fleet = (...vs: [number, "plane" | "copter", number?][]) => useFleet.setState({ vehicles: vs.map(([sysid, cls, takeoff_alt]) => ({ sysid, class: cls, takeoff_alt, armed: false, commands: commands(cls) }) as FleetVehicle) });
const climbedTo = () => invoke.mock.calls.filter((c) => c[0] === "arm_and_takeoff" || c[0] === "takeoff").map((c) => (c[1] as { alt: number }).alt);

let id = 100; // A new system id per test: typed heights are kept per vehicle.
beforeEach(() => {
  id++;
  invoke.mockReset();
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

  it("typed while the plane's parameters were on their way: not replaced when they arrive", () => {
    active("plane", null, id);
    setTakeoffHeight(80);
    active("plane", 60, id);
    expect(takeoffHeight()).toBe(80);
    // Set on the plane by hand after that: the plane's counts again.
    active("plane", 100, id);
    expect(takeoffHeight()).toBe(100);
  });

  it("typed, then the parameters are loaded again: kept", () => {
    active("plane", 60, id);
    setTakeoffHeight(80);
    active("plane", null, id);
    expect(takeoffHeight()).toBe(80);
  });

  it("a plane that may still be a QuadPlane: never the app's 10 m, and its own once the core has it", () => {
    active("plane", null, id, "unknown");
    expect(takeoffHeight()).toBe(50);
    fleet([id, "plane", 120]);
    expect(takeoffHeight()).toBe(120);
  });

  it("the same for one in the fleet that was never active, together with a copter", () => {
    active("copter", null, id);
    fleet([id, "copter"], [id + 1000, "plane"]);
    useFleet.setState((f) => ({ vehicles: f.vehicles.map((v) => (v.class === "plane" ? { ...v, firmware: "ardupilot", vtol: "unknown", commands: commands("plane", "unknown") } : v)) }));
    const all = [id, id + 1000];
    const plan = planAction("takeoff", useFleet.getState().vehicles, { takeoffAlt: takeoffHeight(all), planeTakeoffAlt: takeoffHeight(planesOf(all)) });
    expect(plan.rows.map((r) => r.alt)).toEqual([10, 50]);
  });

  /** Another vehicle of the fleet: a plane that turns out to be set to 120 m once it is active. */
  function otherPlane(known?: number) {
    active("copter", null, id);
    fleet([id, "copter"], [id + 1000, "plane", known]);
    invoke.mockImplementation(async (cmd) => {
      if (cmd === "set_active") active("plane", 120, id + 1000);
      return null;
    });
    openArmFirst({ intent: "takeoff", sysid: id + 1000 });
  }

  it("of a plane that isn't the active vehicle: its own too, and the slide sends that", async () => {
    otherPlane(120);
    expect(takeoffHeight([id + 1000])).toBe(120);
    expect(await armFirstGo()).toBe(true);
    expect(climbedTo()).toEqual([120]);
  });

  it("another height once the plane is active: shown first, nothing is sent", async () => {
    otherPlane();
    expect(await armFirstGo()).toBe(false);
    expect(useArmFirst.getState()).toMatchObject({ busy: false, error: null });
    expect(climbedTo()).toEqual([]);
    expect(await armFirstGo()).toBe(true);
    expect(climbedTo()).toEqual([120]);
  });

  /**
   * The same plane as the app really meets it: made active, with its parameters
   * still on their way. The core sets the height from the plane's TKOFF_ALT and
   * refuses the takeoff until it has read that.
   */
  function planeWithoutParameters(known?: number) {
    active("copter", null, id);
    fleet([id, "copter"], [id + 1000, "plane", known]);
    let read = false;
    invoke.mockImplementation(async (cmd) => {
      if (cmd === "set_active") active("plane", null, id + 1000);
      if (cmd === "read_params") {
        read = true;
        return [{ name: "TKOFF_ALT", value: 120 }];
      }
      if (cmd === "fleet_list") return useFleet.getState().vehicles.map((v) => (v.class === "plane" && read ? { ...v, takeoff_alt: 120 } : v));
      if (cmd === "arm_and_takeoff" && !read) throw "Unknown parameter: TKOFF_ALT";
      return null;
    });
    openArmFirst({ intent: "takeoff", sysid: id + 1000 });
  }

  it("a plane just made active, its parameters still on their way: its height is read first, so the slide isn't refused for an unknown parameter", async () => {
    planeWithoutParameters(120);
    expect(await armFirstGo()).toBe(true);
    expect(useArmFirst.getState().ask).toBeNull();
    expect(climbedTo()).toEqual([120]);
  });

  it("and when its height turns out to be another: shown first, then the next slide sends that", async () => {
    planeWithoutParameters();
    expect(takeoffHeight([id + 1000])).toBe(50);
    expect(await armFirstGo()).toBe(false);
    expect(useArmFirst.getState()).toMatchObject({ busy: false, error: null });
    expect(climbedTo()).toEqual([]);
    expect(takeoffHeight([id + 1000])).toBe(120);
    expect(await armFirstGo()).toBe(true);
    expect(climbedTo()).toEqual([120]);
  });

  it("the active plane right after connecting, before its parameters are here: read as well", async () => {
    active("plane", null, id);
    let read = false;
    invoke.mockImplementation(async (cmd) => {
      if (cmd === "read_params") {
        read = true;
        return [{ name: "TKOFF_ALT", value: 50 }];
      }
      if (cmd === "arm_and_takeoff" && !read) throw "Unknown parameter: TKOFF_ALT";
      return cmd === "fleet_list" ? [] : null;
    });
    await takeoffOrArm();
    expect(await armFirstGo()).toBe(true);
    expect(climbedTo()).toEqual([50]);
  });

  it("another vehicle is made active while the height is read: nothing is sent to it", async () => {
    planeWithoutParameters(120);
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (cmd, ...rest) => {
      if (cmd !== "read_params") return base(cmd, ...rest);
      // Another window switched back to the copter; the core gives the read up.
      active("copter", null, id);
      throw "Cancelled";
    });
    expect(await armFirstGo()).toBe(false);
    expect(climbedTo()).toEqual([]);
    expect(useArmFirst.getState()).toMatchObject({ busy: false, error: expect.stringContaining("nothing was sent") });
  });

  it("the height can't be read: the core refuses before it arms, and the dialog says why", async () => {
    planeWithoutParameters(120);
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (cmd, ...rest) => {
      if (cmd === "read_params") throw "No reply";
      return base(cmd, ...rest);
    });
    expect(await armFirstGo()).toBe(false);
    expect(invoke.mock.calls.filter((c) => c[0] === "arm")).toEqual([]);
    expect(useArmFirst.getState()).toMatchObject({ busy: false, error: expect.stringContaining("TKOFF_ALT") });
    expect(useArmFirst.getState().ask).not.toBeNull();
  });

  it("a copter, or a plane whose parameters are loaded, is asked nothing", async () => {
    active("copter", null, id);
    await takeoffOrArm();
    expect(await armFirstGo()).toBe(true);
    active("plane", 60, id);
    await takeoffOrArm();
    expect(await armFirstGo()).toBe(true);
    expect(invoke.mock.calls.filter((c) => c[0] === "read_params")).toEqual([]);
    expect(climbedTo()).toEqual([10, 60]);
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

  it("several planes: the highest of their own, so that they can be spaced from there", () => {
    active("plane", 30, id);
    fleet([id, "plane", 30], [id + 1000, "plane", 120]);
    expect(takeoffHeight([id, id + 1000])).toBe(120);
  });

  it("planes and copters together: the app's height, and the planes' own for the planes", () => {
    active("copter", null, id);
    fleet([id, "copter"], [id + 1000, "plane", 60], [id + 2000, "plane", 90]);
    const all = [id, id + 1000, id + 2000];
    const plan = planAction("takeoff", useFleet.getState().vehicles, { takeoffAlt: takeoffHeight(all), planeTakeoffAlt: takeoffHeight(planesOf(all)), takeoffStep: 3 });
    expect(plan.rows.map((r) => r.alt)).toEqual([10, 93, 96]);
  });
});
