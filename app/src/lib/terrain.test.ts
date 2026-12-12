import { describe, expect, it } from "vitest";
import { checksLoaded, terrainChip, type TerrainStatus } from "./terrain";

const base: TerrainStatus = {
  enabled: true,
  requests: 3,
  blocks_sent: 40,
  blocks_failed: 0,
  last_request_ms: 200,
  last_failure_ms: null,
  vehicles: [{ sysid: 1, pending: 16, loaded: 40, spacing: 100, terrain_height: null, current_height: null, age_ms: 300, asked_ms: 400, seen_ms: 60_000 }],
  checks: [],
};
const v = (over: Partial<TerrainStatus["vehicles"][0]>) => ({ ...base, vehicles: [{ ...base.vehicles[0], ...over }] });

describe("terrain chip", () => {
  it("shows while the vehicle is loading terrain", () => {
    expect(terrainChip(base, 1)).toEqual({ show: true, tone: "warn", why: "loading", pending: 16, loaded: 40 });
  });
  it("hides once everything is loaded, for other vehicles and stale reports", () => {
    expect(terrainChip(v({ pending: 0 }), 1).show).toBe(false);
    expect(terrainChip(base, 2).show).toBe(false);
    expect(terrainChip(v({ age_ms: 60_000 }), 1).show).toBe(false);
    expect(terrainChip(null, 1).show).toBe(false);
  });
  it("turns red when there is no elevation for the area", () => {
    expect(terrainChip({ ...base, blocks_failed: 4, last_failure_ms: 1500 }, 1)).toMatchObject({ tone: "bad", why: "noData" });
    // An old failure no longer counts.
    expect(terrainChip({ ...base, blocks_failed: 4, last_failure_ms: 60_000 }, 1)).toMatchObject({ why: "loading" });
  });
  it("says when the vehicle waits for its SD card and never asks", () => {
    const sd = v({ pending: 504, loaded: 0, asked_ms: null });
    expect(terrainChip(sd, 1)).toEqual({ show: true, tone: "bad", why: "notAsking", pending: 504, loaded: 0 });
    // Asked long ago and stopped: same thing.
    expect(terrainChip(v({ pending: 504, loaded: 0, asked_ms: 30_000 }), 1)).toMatchObject({ why: "notAsking" });
    // Just connected: give it time to ask first.
    expect(terrainChip(v({ pending: 504, loaded: 0, asked_ms: null, seen_ms: 3000 }), 1)).toMatchObject({ why: "loading" });
    // Asking now, or something loaded: a normal download.
    expect(terrainChip(v({ pending: 504, loaded: 0, asked_ms: 1500 }), 1)).toMatchObject({ why: "loading" });
    expect(terrainChip(v({ pending: 16, loaded: 40, asked_ms: null }), 1)).toMatchObject({ why: "loading" });
  });
  it("turns red when serving is off and the vehicle waits", () => {
    expect(terrainChip({ ...base, enabled: false }, 1)).toMatchObject({ tone: "bad", why: "off" });
  });
});

describe("mission checks", () => {
  it("counts terrain waypoints the vehicle has loaded", () => {
    expect(checksLoaded(null)).toEqual({ loaded: 0, total: 0 });
    const s = { ...base, checks: [{ lat: 1, lon: 2, terrain_height: 100 }, { lat: 1, lon: 3, terrain_height: null }] };
    expect(checksLoaded(s)).toEqual({ loaded: 1, total: 2 });
  });
});
