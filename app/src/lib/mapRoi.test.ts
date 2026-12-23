import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ground = vi.hoisted(() => ({ answer: [] as ((h: number | null) => void)[] }));
vi.mock("./offline", () => ({ groundElevation: () => new Promise<number | null>((r) => ground.answer.push(r)) }));

import { core, type FleetVehicle } from "./core";
import { retryFailed, useFleet, type Job } from "./fleet";
import { mapRoiCommand } from "./mapTools";

const vehicle = (sysid: number) =>
  ({ sysid, active: sysid === 1, firmware: "ardupilot", class: "copter", health: "ok", armed: false, mode: "LOITER", has_home: true, home_lat: 59.9, home_lon: 10.7, commands: { supported: true } }) as unknown as FleetVehicle;

describe("a camera aim that waits for the ground height", () => {
  const sent: { action: unknown; targets: number[] }[] = [];
  // The core's newest camera aim per vehicle.
  const aims: Record<number, number> = {};
  beforeEach(() => {
    sent.length = 0;
    ground.answer.length = 0;
    Object.assign(aims, { 1: 4, 2: 0 });
    vi.spyOn(core, "aimBegin").mockImplementation(async (ids) => ids.map((s) => ++aims[s]));
    vi.spyOn(core, "latestAims").mockImplementation(async (ids) => ids.map((s) => aims[s]));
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
    expect(sent).toMatchObject([{ action: { kind: "roi", lat: 59.91, alts: [[1, 20], [2, 20]], aims: [[1, 5], [2, 1]] }, targets: [1, 2] }]);
  });

  it("leaves out a vehicle whose camera was aimed again meanwhile", async () => {
    await aim(() => aims[1]++);
    expect(sent).toMatchObject([{ action: { kind: "roi", alts: [[2, 20]] }, targets: [2] }]);
  });

  it("is a new aim once confirmed in the preview", async () => {
    useFleet.setState({ vehicles: [{ ...vehicle(1), armed: true }], selection: [1] });
    const done = mapRoiCommand({ lat: 59.91, lon: 10.71 });
    await vi.waitFor(() => expect(ground.answer.length).toBe(2));
    ground.answer.forEach((r, i) => r(i === 0 ? 120 : 100));
    await done;
    expect(sent).toEqual([]);
    const dialog = useFleet.getState().dialog as { kind: string; opts: { aims?: unknown } };
    expect(dialog.kind).toBe("preview");
    expect(dialog.opts.aims).toBeUndefined();
  });

  it("is a new aim when retried", async () => {
    await retryFailed({ kind: "roi", action: { kind: "roi", lat: 59.91, lon: 10.71, alt: 0, aims: [[1, 5]] }, rows: { 1: { sysid: 1, state: "failed" } } } as unknown as Job);
    expect(sent).toMatchObject([{ action: { kind: "roi", lat: 59.91 }, targets: [1] }]);
    expect((sent[0].action as { aims?: unknown }).aims).toBeUndefined();
  });

  it("is dropped when every camera was aimed again", async () => {
    await aim(() => [1, 2].forEach((s) => aims[s]++));
    expect(sent).toEqual([]);
  });
});
