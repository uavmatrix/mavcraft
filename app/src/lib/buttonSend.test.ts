import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { Firmware, Telemetry, VehicleClass, VehicleCommands, VehicleProfile, Vtol } from "./core";
import type { ActionButton } from "./actionButtons";
import { sendButton } from "./buttonSend";
import { answer, useConfirm } from "./safety";
import { useApp } from "./store";
import table from "./vehicleCommands.fixture.json";

function profile(firmware: Firmware, cls: VehicleClass, vtol: Vtol = "no"): VehicleProfile {
  const row = table.find((r) => r.firmware === firmware && r.class === cls && r.vtol === vtol)!;
  return { kind: { firmware, class: cls, vtol }, commands: row.commands as VehicleCommands, modes: row.modes.map((name, i) => ({ name, custom_mode: i })) };
}

function vehicle(p: VehicleProfile | null, armed = false, params: Record<string, number> = {}) {
  useApp.setState({
    vehicleSeen: true,
    profile: p,
    t: { sysid: 7, armed, mode: "STABILIZE", relay_on: 0 } as Telemetry,
    params: Object.fromEntries(Object.entries(params).map(([name, value], index) => [name, { name, value, ptype: 9, index }])),
  });
}

/** Tauri commands sent, without the read-only ones the toasts and stores make. */
const sent = () => invoke.mock.calls.map((c) => [c[0], c[1]]);

const btn = (action: ActionButton["action"], more: Partial<ActionButton> = {}): ActionButton => ({ id: "b", action, ...more });

beforeEach(() => {
  invoke.mockClear();
  useConfirm.setState({ pending: null });
  useApp.setState({ toasts: [] } as never);
});

describe("sendButton sends the vehicle's own command", () => {
  it("returns with the core's RTL on every vehicle", async () => {
    for (const p of [profile("ardupilot", "copter"), profile("ardupilot", "plane"), profile("ardupilot", "rover"), profile("px4", "copter")]) {
      invoke.mockClear();
      vehicle(p, true);
      expect(await sendButton(btn({ type: "rtl" }), "none")).toBe(true);
      expect(sent()).toEqual([["rtl", undefined]]);
    }
  });

  it("holds with each vehicle's own hold mode, never a fixed one", async () => {
    vehicle(profile("ardupilot", "copter"), true);
    await sendButton(btn({ type: "hold" }), "none");
    vehicle(profile("ardupilot", "rover"), true);
    await sendButton(btn({ type: "hold" }), "none");
    vehicle(profile("ardupilot", "plane"), true);
    await sendButton(btn({ type: "hold" }), "none");
    expect(sent()).toEqual([
      ["set_mode", { mode: "BRAKE" }],
      ["set_mode", { mode: "HOLD" }],
      ["set_mode", { mode: "LOITER" }],
    ]);
  });

  it("sends a mode by name for the vehicle it was set up on", async () => {
    vehicle(profile("ardupilot", "copter"));
    expect(await sendButton(btn({ type: "mode", mode: "POSHOLD" }, { for: "ardupilot/copter" }), "none")).toBe(true);
    expect(sent()).toEqual([["set_mode", { mode: "POSHOLD" }]]);
  });

  it("sends nothing when the vehicle became another type", async () => {
    const loiter = btn({ type: "mode", mode: "LOITER" }, { for: "ardupilot/copter" });
    vehicle(profile("ardupilot", "plane"));
    expect(await sendButton(loiter, "none")).toBe(false);
    vehicle(profile("px4", "copter"));
    expect(await sendButton(loiter, "none")).toBe(false);
    vehicle(null);
    expect(await sendButton(loiter, "none")).toBe(false);
    expect(sent()).toEqual([]);
    // The same copter back on the link: the button works again.
    vehicle(profile("ardupilot", "copter"));
    expect(await sendButton(loiter, "none")).toBe(true);
    expect(sent()).toEqual([["set_mode", { mode: "LOITER" }]]);
  });

  it("sends only disarm to an unknown vehicle", async () => {
    vehicle(profile("generic", "copter"), true);
    for (const a of [{ type: "rtl" }, { type: "land" }, { type: "hold" }, { type: "camera" }] as const) expect(await sendButton(btn(a), "slide")).toBe(false);
    expect(await sendButton(btn({ type: "disarm" }), "slide")).toBe(true);
    expect(sent()).toEqual([["arm", { arm: false, force: false }]]);
  });

  it("lands a plane through the core's own land command", async () => {
    vehicle(profile("ardupilot", "plane"), true);
    await sendButton(btn({ type: "land" }), "none");
    expect(sent()).toEqual([["land", undefined]]);
  });

  it("refuses a servo while its function is unknown, and a motor output always", async () => {
    vehicle(profile("ardupilot", "copter"));
    expect(await sendButton(btn({ type: "servo", channel: 9, pwm: 1900 }, { for: "ardupilot/copter" }), "slide")).toBe(false);
    vehicle(profile("ardupilot", "copter"), false, { SERVO9_FUNCTION: 33 });
    expect(await sendButton(btn({ type: "servo", channel: 9, pwm: 1900 }, { for: "ardupilot/copter" }), "slide")).toBe(false);
    vehicle(profile("ardupilot", "copter"), false, { SERVO9_FUNCTION: 28 });
    expect(await sendButton(btn({ type: "servo", channel: 9, pwm: 1900 }, { for: "ardupilot/copter" }), "none")).toBe(true);
    expect(sent()).toEqual([["set_servo", { channel: 9, pwm: 1900 }]]);
  });

  it("triggers the camera on the vehicle on the link", async () => {
    vehicle(profile("ardupilot", "copter"));
    await sendButton(btn({ type: "camera" }), "none");
    expect(sent()).toEqual([["fleet_run", { action: { kind: "triggerCamera" }, targets: [7] }]]);
  });
});

describe("sendButton goes through the guard", () => {
  it("asks before arming unless the slide was done", async () => {
    vehicle(profile("ardupilot", "copter"));
    const p = sendButton(btn({ type: "arm" }), "none");
    expect(useConfirm.getState().pending?.key).toBe("arm");
    expect(sent()).toEqual([]);
    answer(false);
    expect(await p).toBe(false);
    expect(sent()).toEqual([]);
    expect(await sendButton(btn({ type: "arm" }), "slide")).toBe(true);
    expect(sent()).toEqual([["arm", { arm: true, force: false }]]);
  });

  it("asks again when the press was confirmed less than the vehicle now needs", async () => {
    // A double-click mode change, but the vehicle is armed and the mode is not a safe one: click covers it.
    vehicle(profile("ardupilot", "copter"), true);
    expect(await sendButton(btn({ type: "mode", mode: "ACRO" }, { for: "ardupilot/copter" }), "click")).toBe(true);
    // Arm/disarm with only a click: the guard still asks.
    const p = sendButton(btn({ type: "disarm" }), "click");
    expect(useConfirm.getState().pending).toMatchObject({ key: "disarm", danger: true });
    answer(true);
    expect(await p).toBe(true);
  });
});
