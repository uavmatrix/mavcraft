import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ground = vi.hoisted(() => ({ answer: [] as ((h: number | null) => void)[] }));
vi.mock("./offline", () => ({ groundElevation: () => new Promise<number | null>((r) => ground.answer.push(r)) }));

import { core, type FleetVehicle } from "./core";
import { useFleet } from "./fleet";
import { mapCommand, mapRoiCommand } from "./mapTools";
import { aiming } from "./payload";
import { useApp } from "./store";

const vehicle = { sysid: 1, active: true, firmware: "ardupilot", class: "copter", health: "ok", armed: false, mode: "LOITER", has_home: true, home_lat: 59.9, home_lon: 10.7, commands: { supported: true } } as unknown as FleetVehicle;
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("a camera aim that waits for the ground height", () => {
  const sent: unknown[] = [];
  beforeEach(() => {
    sent.length = 0;
    ground.answer.length = 0;
    vi.spyOn(core, "fleetRun").mockImplementation(async (action) => sent.push(action));
    useFleet.setState({ vehicles: [vehicle], selection: [1] });
    useApp.setState({ t: { sysid: 1 } as never });
  });
  afterEach(() => vi.restoreAllMocks());

  const answer = async () => {
    await vi.waitFor(() => expect(ground.answer.length).toBe(2));
    ground.answer.forEach((r, i) => r(i === 0 ? 120 : 100));
  };

  it("is sent when nothing else aimed the camera", async () => {
    const aim = mapRoiCommand({ lat: 59.91, lon: 10.71 });
    await answer();
    await aim;
    await flush();
    expect(sent).toMatchObject([{ kind: "roi", lat: 59.91, alts: [[1, 20]] }]);
  });

  it("is dropped after Stop pointing", async () => {
    const aim = mapRoiCommand({ lat: 59.91, lon: 10.71 });
    mapCommand("roiNone", {});
    await answer();
    await aim;
    await flush();
    expect(sent).toMatchObject([{ kind: "roiNone" }]);
  });

  it("is dropped after the gimbal is turned by hand", async () => {
    const aim = mapRoiCommand({ lat: 59.91, lon: 10.71 });
    await aiming(async () => {})();
    await answer();
    await aim;
    await flush();
    expect(sent).toEqual([]);
  });
});
