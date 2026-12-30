import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { Firmware, Telemetry, VehicleClass, VehicleCommands, VehicleProfile, Vtol } from "./core";
import type { ActionButton } from "./actionButtons";
import { condText, runningStep, sendButton, stopSequence, vehicleId } from "./buttonSend";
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

  it("never completes a confirmation begun on another vehicle", async () => {
    vehicle(profile("ardupilot", "copter"), true);
    const startedOn = vehicleId();
    // Same kind of vehicle, other drone: the first click was on number 7.
    useApp.setState({ t: { ...useApp.getState().t!, sysid: 8 } });
    for (const how of ["click", "hold", "slide"] as const) expect(await sendButton(btn({ type: "disarm" }), how, startedOn)).toBe(false);
    expect(sent()).toEqual([]);
    expect(useApp.getState().toasts.at(-1)?.text).toContain("Another vehicle");
    // On the one it began on it goes out.
    expect(await sendButton(btn({ type: "rtl" }), "click", vehicleId())).toBe(true);
    expect(sent()).toEqual([["rtl", undefined]]);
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
    // Ends with the vehicle's answer (buttonFleet.test.ts).
    void sendButton(btn({ type: "camera" }), "none");
    await vi.waitFor(() => expect(sent().length).toBeGreaterThan(0));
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

describe("toggles, sequences and rules", () => {
  const COPTER = profile("ardupilot", "copter");
  const GRIPPER = { SERVO9_FUNCTION: 0 };
  const servoAt = (pwm: number) => {
    const servo = Array.from({ length: 16 }, () => 0);
    servo[8] = pwm;
    useApp.setState((s) => ({ t: { ...s.t!, servo } }));
  };
  const toggle: ActionButton = {
    id: "tg",
    action: { type: "servo", channel: 9, pwm: 1900 },
    toggle: { action: { type: "servo", channel: 9, pwm: 1100 } },
    for: "ardupilot/copter",
  };

  it("sends the other half of a toggle while the vehicle reports the first", async () => {
    vehicle(COPTER, false, GRIPPER);
    servoAt(1100);
    expect(await sendButton(toggle, "none")).toBe(true);
    servoAt(1900);
    expect(await sendButton(toggle, "none")).toBe(true);
    expect(sent()).toEqual([
      ["set_servo", { channel: 9, pwm: 1900 }],
      ["set_servo", { channel: 9, pwm: 1100 }],
    ]);
  });

  it("refuses while an off-when rule holds, and says why", async () => {
    vehicle(COPTER, false, GRIPPER);
    servoAt(1100);
    expect(await sendButton({ ...toggle, offWhen: [{ v: "armed", op: "eq", x: 0 }] }, "none")).toBe(false);
    expect(sent()).toEqual([]);
    expect(useApp.getState().toasts.at(-1)?.text).toMatch(/not armed/);
  });

  it("runs a sequence in order with its waits, and stops when a rule starts to hold", async () => {
    vi.useFakeTimers();
    try {
      vehicle(COPTER, false, GRIPPER);
      servoAt(1100);
      const drop: ActionButton = {
        id: "seq",
        action: { type: "servo", channel: 9, pwm: 1900 },
        steps: [
          { action: { type: "servo", channel: 9, pwm: 1100 }, wait: 2 },
          { action: { type: "servo", channel: 9, pwm: 1500 }, wait: 1 },
        ],
        offWhen: [{ v: "armed", op: "eq", x: 1 }],
        for: "ardupilot/copter",
      };
      const run = sendButton(drop, "none");
      await vi.advanceTimersByTimeAsync(10);
      expect(runningStep("seq")).toBe(1);
      expect(sent()).toEqual([["set_servo", { channel: 9, pwm: 1900 }]]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(sent()).toHaveLength(2);
      // Armed during the last wait: the rule now holds and the last step isn't sent.
      useApp.setState((s) => ({ t: { ...s.t!, armed: true } }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(await run).toBe(false);
      expect(sent()).toHaveLength(2);
      expect(runningStep("seq")).toBe(-1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a sequence before its next step when asked", async () => {
    vi.useFakeTimers();
    try {
      vehicle(COPTER, false, GRIPPER);
      const b: ActionButton = { id: "s2", action: { type: "servo", channel: 9, pwm: 1900 }, steps: [{ action: { type: "servo", channel: 9, pwm: 1100 }, wait: 5 }], for: "ardupilot/copter" };
      const run = sendButton(b, "none");
      await vi.advanceTimersByTimeAsync(10);
      stopSequence("s2");
      expect(await run).toBe(false);
      expect(sent()).toEqual([["set_servo", { channel: 9, pwm: 1900 }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a sequence when the vehicle refuses a step", async () => {
    vehicle(COPTER, false, GRIPPER);
    invoke.mockImplementation(async (cmd: unknown) => {
      if (cmd === "set_servo") throw { code: "rejected", detail: "MAV_RESULT_DENIED" };
      return undefined;
    });
    try {
      const b: ActionButton = { id: "rf", action: { type: "servo", channel: 9, pwm: 1900 }, steps: [{ action: { type: "servo", channel: 9, pwm: 1100 }, wait: 0 }], for: "ardupilot/copter" };
      expect(await sendButton(b, "none")).toBe(false);
      expect(sent().filter(([c]) => c === "set_servo")).toHaveLength(1);
    } finally {
      invoke.mockImplementation(async () => undefined);
    }
  });

  it("stops a sequence when another vehicle becomes active during a wait", async () => {
    vi.useFakeTimers();
    try {
      vehicle(COPTER, false, GRIPPER);
      const b: ActionButton = { id: "vc", action: { type: "servo", channel: 9, pwm: 1900 }, steps: [{ action: { type: "servo", channel: 9, pwm: 1100 }, wait: 2 }], for: "ardupilot/copter" };
      const run = sendButton(b, "none");
      await vi.advanceTimersByTimeAsync(10);
      useApp.setState((s) => ({ t: { ...s.t!, sysid: 8 } }));
      await vi.advanceTimersByTimeAsync(2000);
      expect(await run).toBe(false);
      expect(sent()).toEqual([["set_servo", { channel: 9, pwm: 1900 }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't send when a rule starts to hold while the safety dialog asks", async () => {
    vehicle(COPTER, true, GRIPPER);
    const b: ActionButton = { id: "dlg", action: { type: "mode", mode: "AUTO" }, offWhen: [{ v: "mode", op: "eq", x: "RTL" }], for: "ardupilot/copter" };
    const p = sendButton(b, "none");
    await vi.waitFor(() => expect(useConfirm.getState().pending).not.toBeNull());
    useApp.setState((s) => ({ t: { ...s.t!, mode: "RTL" } }));
    answer(true);
    await p;
    expect(sent().filter(([c]) => c === "set_mode")).toEqual([]);
  });

  it("describes rules in words", () => {
    expect(condText({ v: "servo:9", op: "gt", x: 1800 })).toBe("Servo 9 > 1800 µs");
    expect(condText({ v: "armed", op: "eq", x: 0 })).toBe("not armed");
    expect(condText({ v: "relay:2", op: "eq", x: 1 })).toBe("relay 2 is on");
  });
});

describe("takeoff and mission buttons on a disarmed vehicle", () => {
  it("ask to arm first instead of sending a takeoff that does nothing", async () => {
    const { useArmFirst, closeArmFirst } = await import("./armFirst");
    closeArmFirst();
    vehicle(profile("ardupilot", "copter"), false);
    expect(await sendButton(btn({ type: "takeoff", alt: 12 }), "slide")).toBe(false);
    expect(sent()).toEqual([]);
    expect(useArmFirst.getState().ask).toMatchObject({ intent: "takeoff", alt: 12 });
    closeArmFirst();
  });

  it("a TAKEOFF mode button on a disarmed plane asks the same way", async () => {
    const { useArmFirst, closeArmFirst } = await import("./armFirst");
    closeArmFirst();
    vehicle(profile("ardupilot", "plane"), false);
    expect(await sendButton(btn({ type: "mode", mode: "TAKEOFF" }, { for: "ardupilot/plane" }), "slide")).toBe(false);
    expect(sent()).toEqual([]);
    expect(useArmFirst.getState().ask).toMatchObject({ intent: "takeoff", mode: "TAKEOFF" });
    closeArmFirst();
  });
});
