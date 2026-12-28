// What stays on screen after a command from the preview: for one vehicle nothing but a pop-up.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreEvent, FleetVehicle } from "./core";
import table from "./vehicleCommands.fixture.json";

let onEvent: (e: CoreEvent) => void = () => {};
let refuse = false;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string) => {
    if (cmd === "fleet_run" && refuse) throw new Error("refused");
    return cmd === "fleet_run" ? 1 : cmd === "fleet_list" ? [] : null;
  },
  Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (_n: string, cb: (e: { payload: CoreEvent }) => void) => ((onEvent = (payload) => cb({ payload })), () => {})), emit: vi.fn(async () => {}) }));

const { confirmPlan, startFleetBridge, stopAll, useFleet } = await import("./fleet");
const { planAction } = await import("./fleetPlan");
const { useApp } = await import("./store");
await import("../i18n");

const copter = (sysid: number) => {
  const k = table.find((r) => r.firmware === "ardupilot" && r.class === "copter")!;
  return { sysid, firmware: "ardupilot", class: "copter", vtol: "no", commands: k.commands, mode: "GUIDED", armed: true, airborne: true, has_position: true, lat: 59.9, lon: 10.7, alt_rel: 10, health: "ok" } as unknown as FleetVehicle;
};
const send = (...vs: FleetVehicle[]) => {
  useFleet.setState({ vehicles: vs, jobs: {}, dialog: { kind: "preview", action: "rtl", targets: vs.map((v) => v.sysid), opts: {} } });
  return confirmPlan(planAction("rtl", vs));
};
const ended = (sysid: number, step: "done" | "failed") => onEvent({ type: "fleetJob", job: 1, sysid, step, reason: "timeout", detail: "" } as unknown as CoreEvent);
const dialog = () => useFleet.getState().dialog?.kind ?? null;
const popups = () => useApp.getState().toasts.map((x) => `${x.kind}: ${x.text}`);

describe("a confirmed command", () => {
  beforeEach(async () => {
    refuse = false;
    useApp.setState({ toasts: [] });
    await startFleetBridge();
  });

  it("for one vehicle: closes the preview, and a pop-up says it was taken", async () => {
    await send(copter(1));
    expect(dialog()).toBeNull();
    ended(1, "done");
    expect(dialog()).toBeNull();
    expect(popups()).toEqual(["ok: Return to launch · Copter 1"]);
  });

  it("for one vehicle: the pop-up says why it failed", async () => {
    await send(copter(1));
    ended(1, "failed");
    expect(popups()).toEqual(["error: Return to launch · Copter 1: No answer"]);
  });

  it("for one vehicle: the pop-up keeps what the progress view would add", async () => {
    await send(copter(1));
    onEvent({ type: "fleetJob", job: 1, sysid: 1, step: "note", code: "noAck" } as unknown as CoreEvent);
    ended(1, "done");
    expect(popups()).toEqual(["ok: Return to launch · Copter 1: Sent; this message has no acknowledgement"]);
  });

  it("Stop all with one vehicle flying: no box either", async () => {
    useFleet.setState({ vehicles: [copter(1)], jobs: {}, dialog: null });
    await stopAll();
    expect(dialog()).toBeNull();
    ended(1, "done");
    expect(popups()).toHaveLength(1);
  });

  it("that wasn't sent: the preview stays", async () => {
    refuse = true;
    await send(copter(1));
    expect(dialog()).toBe("preview");
  });

  it("for several vehicles: shows how each is doing", async () => {
    await send(copter(1), copter(2));
    expect(dialog()).toBe("job");
  });
});
