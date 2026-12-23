import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ground = vi.hoisted(() => ({ answer: [] as ((h: number | null) => void)[] }));
vi.mock("./offline", () => ({ groundElevation: () => new Promise<number | null>((r) => ground.answer.push(r)) }));

import { core, type FleetVehicle } from "./core";
import { useFleet } from "./fleet";
import { mapRoiCommand } from "./mapTools";

const vehicle = (sysid: number) =>
  ({ sysid, active: sysid === 1, firmware: "ardupilot", class: "copter", health: "ok", armed: false, mode: "LOITER", has_home: true, home_lat: 59.9, home_lon: 10.7, commands: { supported: true } }) as unknown as FleetVehicle;

describe("a camera aim that waits for the ground height", () => {
  const sent: { action: unknown; targets: number[] }[] = [];
  // The core's count of camera aims per vehicle.
  const counts: Record<number, number> = {};
  beforeEach(() => {
    sent.length = 0;
    ground.answer.length = 0;
    Object.assign(counts, { 1: 4, 2: 0 });
    vi.spyOn(core, "aimBegin").mockImplementation(async (ids) => ids.map((s) => ++counts[s]));
    vi.spyOn(core, "aimCounts").mockImplementation(async (ids) => ids.map((s) => counts[s]));
    vi.spyOn(core, "fleetRun").mockImplementation(async (action, targets) => sent.push({ action, targets }));
    useFleet.setState({ vehicles: [vehicle(1), vehicle(2)], selection: [1, 2] });
  });
  afterEach(() => vi.restoreAllMocks());

  /** Point the camera at a hill 20 m above home; `during` happens before the map answers. */
  const aim = async (during: () => void) => {
    const done = mapRoiCommand({ lat: 59.91, lon: 10.71 });
    await vi.waitFor(() => expect(ground.answer.length).toBe(3));
    during();
    ground.answer.forEach((r, i) => r(i === 0 ? 120 : 100));
    await done;
  };

  it("is sent when nothing else aimed the camera", async () => {
    await aim(() => {});
    expect(sent).toMatchObject([{ action: { kind: "roi", lat: 59.91, alts: [[1, 20], [2, 20]] }, targets: [1, 2] }]);
  });

  it("leaves out a vehicle whose camera was aimed again meanwhile", async () => {
    await aim(() => counts[1]++);
    expect(sent).toMatchObject([{ action: { kind: "roi", alts: [[2, 20]] }, targets: [2] }]);
  });

  it("is dropped when every camera was aimed again", async () => {
    await aim(() => [1, 2].forEach((s) => counts[s]++));
    expect(sent).toEqual([]);
  });
});
