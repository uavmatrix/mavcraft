// Terrain for the vehicle: the core answers ArduPilot's TERRAIN_REQUESTs with
// ground heights from the elevation tiles (cached, and offline areas). This
// keeps the on/off setting in step with the core, polls its status, and
// decides when the top bar shows a small "Terrain" chip: only while the
// vehicle is still loading ground data, or can't get it.
import { create } from "zustand";
import { core, inTauri } from "./core";
import { useApp } from "./store";

export type VehicleTerrain = {
  sysid: number;
  pending: number;
  loaded: number;
  spacing: number;
  terrain_height: number | null;
  current_height: number | null;
  age_ms: number;
  /** Since this vehicle last asked for terrain (TERRAIN_REQUEST); null if it never did. */
  asked_ms: number | null;
  /** Since this vehicle was first heard about terrain. */
  seen_ms: number;
};

export type TerrainCheck = { lat: number; lon: number; terrain_height: number | null };

export type TerrainStatus = {
  enabled: boolean;
  requests: number;
  blocks_sent: number;
  blocks_failed: number;
  last_request_ms: number | null;
  last_failure_ms: number | null;
  vehicles: VehicleTerrain[];
  checks: TerrainCheck[];
};

export const useTerrain = create<{ status: TerrainStatus | null }>(() => ({ status: null }));

/** A failure this recent still counts (the vehicle asks again about once a second). */
const FAIL_RECENT_MS = 10_000;
/** A report older than this is stale (the vehicle went quiet or away). */
const STALE_MS = 10_000;
/** Blocks pending, none loaded and no request for this long: the vehicle isn't asking. */
const NOT_ASKING_MS = 10_000;

export type ChipWhy = "loading" | "noData" | "off" | "notAsking";
export type TerrainChip = { show: false } | { show: true; tone: "warn" | "bad"; why: ChipWhy; pending: number; loaded: number };

/** What the top bar shows for vehicle `sysid`: nothing once its terrain is loaded. */
export function terrainChip(s: TerrainStatus | null, sysid: number | undefined): TerrainChip {
  const v = s?.vehicles.find((x) => x.sysid === sysid);
  if (!s || !v || v.age_ms > STALE_MS || v.pending === 0) return { show: false };
  const failing = s.last_failure_ms !== null && s.last_failure_ms < FAIL_RECENT_MS;
  // ArduPilot asks nothing while it waits to read its own SD card, so its
  // report shows whole grids pending (56 blocks each) and nothing loaded
  // however long we wait. Sending more can't help: say where the problem is.
  const notAsking = v.loaded === 0 && v.seen_ms >= NOT_ASKING_MS && (v.asked_ms === null || v.asked_ms >= NOT_ASKING_MS);
  const why: ChipWhy = notAsking ? "notAsking" : !s.enabled ? "off" : failing ? "noData" : "loading";
  return { show: true, tone: why === "loading" ? "warn" : "bad", why, pending: v.pending, loaded: v.loaded };
}

/** Ground of the last mission's terrain waypoints that the vehicle has loaded. */
export function checksLoaded(s: TerrainStatus | null): { loaded: number; total: number } {
  const c = s?.checks ?? [];
  return { loaded: c.filter((x) => x.terrain_height !== null).length, total: c.length };
}

const POLL_MS = 1000;

if (inTauri) {
  let last: boolean | null = null;
  const sync = () => {
    const on = useApp.getState().settings.terrainServe;
    if (on !== last) {
      last = on;
      void core.terrainServe(on).catch(() => {});
    }
  };
  sync();
  useApp.subscribe(sync);
  // Cheap: a small struct once a second, only while a vehicle is connected.
  setInterval(() => {
    if (!useApp.getState().t) {
      if (useTerrain.getState().status) useTerrain.setState({ status: null });
      return;
    }
    void core
      .terrainStatus()
      .then((status) => useTerrain.setState({ status }))
      .catch(() => {});
  }, POLL_MS);
}
