// Buttons whose command goes through the fleet jobs (Take picture, Change
// speed): what the vehicle answers counts, as for every other button.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CoreEvent, FleetVehicle, Telemetry, VehicleProfile } from "./core";
import type { ActionButton } from "./actionButtons";
import table from "./vehicleCommands.fixture.json";

let onEvent: (e: CoreEvent) => void = () => {};
/** How the vehicle ends each kind of job. */
let end: "done" | "failed" = "done";
let jobs = 0;
const sent: string[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: { action?: { kind: string } }) => {
    if (cmd === "set_servo") sent.push("servo");
    if (cmd !== "fleet_run") return cmd === "fleet_list" ? [] : undefined;
    const job = ++jobs;
    sent.push(args!.action!.kind);
    setTimeout(() => onEvent({ type: "fleetJob", job, sysid: 1, step: end, reason: "rejected", detail: "MAV_RESULT_UNSUPPORTED" } as unknown as CoreEvent), 5);
    return job;
  }),
  Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_n: string, f: (e: { payload: CoreEvent }) => void) => {
    onEvent = (payload) => f({ payload });
    return () => {};
  }),
}));

const { startFleetBridge, useFleet } = await import("./fleet");
const { lastPress, sendButton } = await import("./buttonSend");
const { useApp } = await import("./store");

const row = table.find((r) => r.firmware === "ardupilot" && r.class === "copter" && r.vtol === "no")!;
const copter = { sysid: 1, active: true, firmware: "ardupilot", class: "copter", vtol: "no", commands: row.commands, mode: "GUIDED", armed: true, airborne: true, has_position: true, lat: 59.9, lon: 10.7, alt_rel: 10, health: "ok" } as unknown as FleetVehicle;
const button = (b: Partial<ActionButton>): ActionButton => ({ id: "b", action: { type: "camera" }, for: "ardupilot/copter", ...b });
const errors = () => useApp.getState().toasts.filter((x) => x.kind === "error").map((x) => x.text);

beforeEach(async () => {
  await startFleetBridge(true);
  sent.length = 0;
  end = "done";
  useApp.setState({
    toasts: [],
    vehicleSeen: true,
    profile: { kind: { firmware: "ardupilot", class: "copter", vtol: "no" }, commands: row.commands, modes: row.modes.map((name, i) => ({ name, custom_mode: i })) } as unknown as VehicleProfile,
    t: { sysid: 1, compid: 1, armed: true, airborne: true, mode: "GUIDED", relay_on: 0 } as unknown as Telemetry,
    params: { SERVO9_FUNCTION: { name: "SERVO9_FUNCTION", value: 0, ptype: 2, index: 0 } },
  } as never);
  useFleet.setState({ vehicles: [copter], jobs: {}, dialog: null });
});
afterEach(() => vi.clearAllTimers());

it("says why a picture was refused", async () => {
  end = "failed";
  expect(await sendButton(button({}), "slide")).toBe(false);
  expect(sent).toEqual(["triggerCamera"]);
  expect(errors()).toHaveLength(1);
});

it("stops a sequence at a speed or a picture the vehicle refuses", async () => {
  const steps: ActionButton["steps"] = [{ action: { type: "servo", channel: 9, pwm: 1900 }, wait: 0 }];
  for (const action of [{ type: "speed", speed: 5 }, { type: "camera" }] as ActionButton["action"][]) {
    sent.length = 0;
    end = "failed";
    expect(await sendButton(button({ action, steps }), "slide"), action.type).toBe(false);
    expect(sent, action.type).toHaveLength(1);
    // Taken, the next step goes.
    end = "done";
    expect(await sendButton(button({ action, steps }), "slide"), action.type).toBe(true);
    expect(sent.at(-1), action.type).toBe("servo");
  }
});

it("leaves a toggle off when the speed was refused", async () => {
  const b = button({ id: "tg", action: { type: "speed", speed: 5 }, toggle: { action: { type: "speed", speed: 10 } } });
  end = "failed";
  expect(await sendButton(b, "slide")).toBe(false);
  expect(sent).toEqual(["changeSpeed"]);
  expect(lastPress("tg")).toBeUndefined();
});
