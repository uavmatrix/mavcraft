import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false }));

import { applyMapState } from "./mapWindow";
import { fleetLive } from "./fleet";
import { live, useApp } from "./store";
import { useGeo } from "./geofence";
import { useOverlays } from "./planImport";
import type { MissionItem } from "./core";

const wp = (seq: number): MissionItem => ({ seq, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 59.9 + seq / 1000, y: 10.7, z: 30 });

describe("map window state from the main window", () => {
  beforeEach(() => {
    live.trail = [];
    live.trailRev = 0;
    fleetLive.trails = {};
    useApp.setState({ mission: [] });
  });

  it("takes the mission", () => {
    applyMapState({ mission: [wp(0), wp(1)] });
    expect(useApp.getState().mission).toHaveLength(2);
  });

  it("takes the geofence and rally points, and leaves the mission alone when only they change", () => {
    applyMapState({ mission: [wp(0)] });
    const zone = { kind: "circle" as const, inclusion: true, points: [{ lat: 59.9, lon: 10.7 }], radius: 100 };
    applyMapState({ zones: [zone], rally: [{ lat: 59.9, lon: 10.71, alt: 30 }] });
    expect(useGeo.getState().zones).toEqual([zone]);
    expect(useGeo.getState().rally).toHaveLength(1);
    expect(useApp.getState().mission).toHaveLength(1);
  });

  it("takes the imported overlays, and the last one being removed", () => {
    const overlay = { id: 1, name: "power-lines.kml", visible: true, features: [{ name: "", shape: "point" as const, points: [{ lat: 59.9, lon: 10.7, alt: null }] }] };
    applyMapState({ overlays: [overlay] });
    applyMapState({ rally: [] });
    expect(useOverlays.getState().overlays).toEqual([overlay]);
    applyMapState({ overlays: [] });
    expect(useOverlays.getState().overlays).toEqual([]);
  });

  it("takes the trail flown before the window opened, and redraws it", () => {
    live.trail = [[1, 1]];
    applyMapState({ mission: [], trail: [[0, 0], [0.5, 0.5], [1, 1]] });
    expect(live.trail).toHaveLength(3);
    expect(live.trailRev).toBe(1);
  });

  it("keeps its own trail when that is already longer", () => {
    live.trail = [[0, 0], [1, 1]];
    applyMapState({ mission: [], trail: [[0, 0]] });
    expect(live.trail).toHaveLength(2);
    expect(live.trailRev).toBe(0);
  });

  it("puts each vehicle's earlier trail before the points this window already has", () => {
    fleetLive.trails = { 2: [[5, 5]] };
    applyMapState({ mission: [], trails: { 2: [[3, 3], [4, 4]], 3: [[7, 7]] } });
    expect(fleetLive.trails[2]).toEqual([[3, 3], [4, 4], [5, 5]]);
    expect(fleetLive.trails[3]).toEqual([[7, 7]]);
  });
});
