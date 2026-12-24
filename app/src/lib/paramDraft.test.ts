import { beforeEach, describe, expect, it, vi } from "vitest";

const handlers: Record<string, (e: { payload: unknown }) => void> = {};
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "link_info" ? { connected: true, url: "serial:COM5:57600", demo: false, vehicle: true } : [])),
  Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    handlers[name] = cb;
    return () => {};
  }),
}));
vi.stubGlobal("window", globalThis);

import { startBridge } from "./actions";
import { fleetLive } from "./fleet";
import { claimParamDraft, useParamDraft, withoutWritten } from "./paramDraft";
import { vehicleSwitches } from "./store";
import type { FleetVehicle } from "./core";

const send = async (payload: Record<string, unknown>) => {
  handlers.core({ payload });
  await new Promise((r) => setTimeout(r, 0));
};
const typed = { FS_THR_ENABLE: "2" };

/** What the page shows for this drone once it is open. */
const open = (shown: string) => {
  claimParamDraft(shown);
  return useParamDraft.getState().edits;
};
const type = () => useParamDraft.setState({ edits: typed });

describe("parameter values typed and not written", () => {
  beforeEach(async () => {
    await startBridge();
    open("1:1");
    type();
  });

  it("are there again for the same drone", () => {
    expect(open("1:1")).toEqual(typed);
  });

  it("never reach another drone, or the same id after a switch", () => {
    expect(open("2:2")).toEqual({});
    expect(open("1:1")).toEqual({});
    type();
    vehicleSwitches.n++;
    expect(open("1:1")).toEqual({});
  });

  it("go when a link opens, or the drone's own link is cut", async () => {
    await send({ type: "linkOpened", url: "serial:COM5:57600" });
    expect(open("1:1")).toEqual({});

    fleetLive.vehicles = [{ sysid: 1, active: true, link: "serial:COM5:57600" } as FleetVehicle];
    type();
    await send({ type: "linkReconnecting", url: "serial:COM9:57600", attempt: 1 });
    expect(open("1:1")).toEqual(typed);
    await send({ type: "linkReconnecting", url: "serial:COM5:57600", attempt: 1 });
    expect(open("1:1")).toEqual({});
  });

  it("go when the drone is removed", async () => {
    await send({ type: "vehicleLost", sysid: 1, gone: true });
    expect(open("1:1")).toEqual({});
  });

  it("leave with the write that sent them, unless refused or typed again since", () => {
    expect(withoutWritten({ A: "1", B: "2", C: "30", D: "4" }, { A: "1", B: "2", C: "3" }, { B: "2" })).toEqual({ B: "2", C: "30", D: "4" });
  });
});
