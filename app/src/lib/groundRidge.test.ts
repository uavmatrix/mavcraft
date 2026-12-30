// Where a height is a request of its own (Kartverket), the ground check finds
// the high ground of a long route with the terrain tiles and asks for few heights.
import { describe, expect, it, vi } from "vitest";
import type { MissionItem } from "./core";
import { groundElevation, quickGround } from "./offline";
import { useApp } from "./store";
import { computeProfile } from "./terrainProfile";

const ridge = (lon: number) => Math.max(0, 120 - Math.abs(lon - 10.3026) * 66_000);
vi.mock("./offline", async (real) => ({
  ...(await real<typeof import("./offline")>()),
  // 7 m apart, as two sources of heights are.
  groundElevation: vi.fn(async (_lat: number, lon: number) => 107 + ridge(lon)),
  quickGround: vi.fn(async (_lat: number, lon: number) => 100 + ridge(lon)),
}));

const row = (command: number, frame: number, y: number, z: number): MissionItem => ({ seq: 0, frame, command, param1: 0, param2: 0, param3: 0, param4: 0, x: 60, y, z });

describe("the high ground of a long route", () => {
  it("is found with the terrain tiles, its height comes from the chosen provider", async () => {
    const p = (await computeProfile([row(16, 0, 10, 107), row(16, 3, 10.9, 60)], 30, groundElevation, null))!;
    expect(Math.max(...p.ground.map((g) => g!))).toBeGreaterThan(107 + 110);
    expect(vi.mocked(groundElevation).mock.calls.length).toBeLessThan(320);
    expect(vi.mocked(quickGround).mock.calls.length).toBeGreaterThan(1500);
  });

  it("isn't looked for with ground heights turned off", async () => {
    const { quickGround: quick } = await vi.importActual<typeof import("./offline")>("./offline");
    const fetched = vi.spyOn(globalThis, "fetch");
    useApp.getState().setSettings({ elevationProvider: "off" });
    expect(await quick(60, 10)).toBeNull();
    expect(fetched).not.toHaveBeenCalled();
  });
});
