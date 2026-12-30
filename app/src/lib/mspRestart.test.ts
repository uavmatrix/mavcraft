import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FleetVehicle } from "./core";
import { useFleet } from "./fleet";
import { goneBoards, noteMspRestart, resetMspRestart, useMspRestart, watchMspRestarts } from "./mspRestart";
import { rebootSent } from "./rebootWatch";
import { useApp } from "./store";

const v = (sysid: number, health: FleetVehicle["health"] = "ok", link = "msp:serial:COM5:115200") => ({ sysid, health, link }) as FleetVehicle;
const waiting = () => useMspRestart.getState().waiting;

watchMspRestarts();

describe("settings an INAV or Betaflight board uses after a restart", () => {
  beforeEach(() => {
    useFleet.setState({ vehicles: [v(1), v(2)] });
    useApp.setState({ t: { sysid: 1 } as never });
    resetMspRestart();
    noteMspRestart(1, "frame");
    noteMspRestart(1, "radio");
    noteMspRestart(1, "frame");
    noteMspRestart(2, "radio");
  });

  it("wait per board and page", () => {
    expect(waiting()).toEqual({ 1: ["frame", "radio"], 2: ["radio"] });
  });

  it("stop waiting on the board that took the reboot, not when it refused", async () => {
    rebootSent(Promise.reject(new Error("armed")));
    await Promise.resolve();
    expect(Object.keys(waiting())).toEqual(["1", "2"]);
    rebootSent(Promise.resolve());
    await Promise.resolve();
    expect(waiting()).toEqual({ 2: ["radio"] });
  });

  it("stop waiting when the board went away, as when its plug is pulled", () => {
    useFleet.setState({ vehicles: [v(1, "stale"), v(2)] });
    expect(Object.keys(waiting())).toEqual(["1", "2"]);
    useFleet.setState({ vehicles: [v(1, "lost"), v(2)] });
    expect(waiting()).toEqual({ 2: ["radio"] });
    // A gap on a network link is no restart.
    expect(goneBoards([2], [v(2, "lost", "msp:tcp:10.0.0.2:5761")], [])).toEqual([]);
    // A window that just opened hasn't heard the board yet.
    expect(goneBoards([2], [], [])).toEqual([]);
    expect(goneBoards([2], [], [v(2)])).toEqual([2]);
  });
});
