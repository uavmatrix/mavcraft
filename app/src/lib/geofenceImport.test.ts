import { describe, expect, it } from "vitest";
import { useGeo } from "./geofence";
import { fenceToZones, rallyForFile, zonesToFence } from "./geofenceImport";
import { planSinks, useImportTargets } from "./planImport";

const fence = {
  polygons: [{ inclusion: false, points: [{ lat: 1, lon: 2 }, { lat: 1, lon: 3 }, { lat: 2, lon: 3 }] }],
  circles: [{ inclusion: true, lat: 5, lon: 6, radius: 300 }],
};

describe("geofence import", () => {
  it("converts a .plan fence to zones and back", () => {
    const z = fenceToZones(fence);
    expect(z[1]).toEqual({ kind: "circle", inclusion: true, points: [{ lat: 5, lon: 6 }], radius: 300 });
    expect(zonesToFence(z)).toEqual(fence);
  });
  it("loads and saves through the plan sinks", () => {
    planSinks.fence!.load(fence);
    planSinks.rally!.load([{ lat: 1, lon: 2, alt: 30 }]);
    expect(useGeo.getState().zones).toHaveLength(2);
    expect(useGeo.getState().fenceDirty).toBe(true);
    expect(planSinks.rally!.save()).toEqual([{ lat: 1, lon: 2, alt: 30 }]);
  });
  it("saves the ground under rally points measured from it", async () => {
    const home = { lat: 1, lon: 2, alt: 30 };
    const terrain = { lat: 3, lon: 4, alt: 30, frame: 10 };
    expect(await rallyForFile([home, terrain], async () => 600)).toEqual([home, { ...terrain, ground: 600 }]);
    expect(await rallyForFile([terrain], () => Promise.reject(new Error("offline")))).toEqual([{ ...terrain, ground: null }]);
  });
  it("adds an imported polygon as a keep-out zone", () => {
    useGeo.getState().set({ zones: [], layer: "mission" });
    const out = useImportTargets.getState().targets.find((t) => t.id === "fence-out")!;
    out.use([{ lat: 1, lon: 1 }, { lat: 1, lon: 2 }, { lat: 2, lon: 2 }]);
    expect(useGeo.getState().zones[0].inclusion).toBe(false);
    expect(useGeo.getState().layer).toBe("fence");
  });
});
