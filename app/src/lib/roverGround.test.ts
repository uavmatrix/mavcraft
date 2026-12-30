// A rover or boat drives its route: its waypoints have height 0, and on a hill every leg was called too close to the
// ground or in it, in red, and Write warned about it.
import { describe, expect, it } from "vitest";
import { legClearance, lowestClearance, lowSamples } from "./clearance";
import type { MissionItem } from "./core";
import { heightChart } from "./heightChart";
import { isUnder } from "./routePieces";
import { useApp } from "./store";
import { computeProfile, drivesRoute, firstGroundHit } from "./terrainProfile";

const row = (lon: number, z = 0, frame = 3, command = 16): MissionItem => ({ seq: 0, frame, command, param1: 0, param2: 0, param3: 0, param4: 0, x: 60, y: lon, z });
const plan = [row(10, 100, 0), row(10.001), row(10.002, 30), { ...row(0, 0, 2, 177), x: 0, y: 0, param1: 1, param2: 1 }, row(10.003)];
const hill = async (_: number, lon: number) => 100 + (lon - 10) * 10_000;
const vehicle = (cls: string) => useApp.setState({ vehicleSeen: true, t: { firmware: "ardupilot", class: cls } as never });

describe("a rover's route over a hill", () => {
  it("lies on the ground and never hits it", async () => {
    vehicle("rover");
    expect(drivesRoute()).toBe(true);
    const p = (await computeProfile(plan, 20, hill))!;
    expect(p.planned).toEqual(p.ground);
    expect(p.jumps).toHaveLength(1);
    for (const x of [p, ...p.jumps!]) expect(x.warnings).toEqual([]);
    // Nor a building the route passes in the 3D view.
    const tops = p.ground.map((g) => g! + 8);
    expect(legClearance(p, tops, 20, () => 0)).toEqual([]);
    expect(lowestClearance(p, tops)).toBeNull();
    const low = lowSamples(p, tops, 20);
    expect(p.samples.some((_, i) => isUnder(p, p.ground, low, i))).toBe(false);
    expect(heightChart(p, { w: 900, h: 200, pad: { l: 10, r: 10, t: 10, b: 10 }, frame: "rel", minClearance: 20, tops: null, markW: 20 })!.floor).toBe("");
    expect(await firstGroundHit(plan, hill)).toBeNull();
  });

  it("leaves a camera target at its own height", async () => {
    vehicle("rover");
    const p = (await computeProfile([...plan, row(10.002, 30, 3, 195)], 20, hill))!;
    // 30 m over home, which is at 100 m.
    expect(p.looks!.map((x) => x.amsl)).toEqual([130]);
  });

  it("is still checked for an aircraft", async () => {
    vehicle("copter");
    const p = (await computeProfile(plan, 20, hill))!;
    expect(legClearance(p, null, 20, () => 0).length).toBeGreaterThan(0);
    expect(await firstGroundHit(plan, hill)).not.toBeNull();
  });
});
