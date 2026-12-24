import { describe, expect, it } from "vitest";
import { useGeo } from "./geofence";
import { fenceToZones, rallyForFile, replacesGeo, zonesToFence } from "./geofenceImport";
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
  it("keeps the fence's return point in the file, and never the one of the fence before", () => {
    const ret = { lat: 1.5, lon: 2.5, alt: 40 };
    planSinks.fence!.load({ ...fence, ret });
    expect(useGeo.getState().ret).toEqual(ret);
    expect(planSinks.fence!.save()).toEqual({ ...fence, ret });
    planSinks.fence!.load(fence);
    expect(useGeo.getState().ret).toBeNull();
    expect(planSinks.fence!.save()).toEqual(fence);
  });
  it("saves the ground under rally points measured from it", async () => {
    const home = { lat: 1, lon: 2, alt: 30 };
    const terrain = { lat: 3, lon: 4, alt: 30, frame: 10 };
    expect(await rallyForFile([home, terrain], async () => 600)).toEqual([home, { ...terrain, ground: 600 }]);
    expect(await rallyForFile([terrain], () => Promise.reject(new Error("offline")))).toEqual([{ ...terrain, ground: null }]);
  });
  it("lets go of the fence and rally points of the plan before, but not of the vehicle's", () => {
    const empty = { mission: [], fence: { polygons: [], circles: [] }, rally: [], skipped: 0 };
    const plan = { ...empty, whole: true };
    planSinks.fence!.load(fence);
    planSinks.rally!.load([{ lat: 1, lon: 2, alt: 30 }]);
    expect(replacesGeo(plan)).toEqual({ fence: true, rally: true });
    // A .waypoints file has only the mission.
    expect(replacesGeo(empty)).toEqual({ fence: false, rally: false });
    // Read from the vehicle or written to it.
    useGeo.getState().set({ fenceDirty: false, rallyDirty: false });
    expect(replacesGeo(plan)).toEqual({ fence: false, rally: false });
    expect(replacesGeo({ ...plan, fence, rally: [{ lat: 1, lon: 2, alt: 30 }] })).toEqual({ fence: true, rally: true });
    expect(replacesGeo({ ...plan, fence: { ...plan.fence, ret: { lat: 1, lon: 2, alt: 30 } } })).toEqual({ fence: true, rally: false });
    useGeo.getState().set({ zones: [], rally: [], fenceDirty: true, rallyDirty: true });
    expect(replacesGeo(plan)).toEqual({ fence: false, rally: false });
    // A plan with only a return point.
    useGeo.getState().set({ ret: { lat: 1, lon: 2 } });
    expect(replacesGeo(plan)).toEqual({ fence: true, rally: false });
  });
  it("adds an imported polygon as a keep-out zone", () => {
    useGeo.getState().set({ zones: [], layer: "mission" });
    const out = useImportTargets.getState().targets.find((t) => t.id === "fence-out")!;
    out.use([{ lat: 1, lon: 1 }, { lat: 1, lon: 2 }, { lat: 2, lon: 2 }]);
    expect(useGeo.getState().zones[0].inclusion).toBe(false);
    expect(useGeo.getState().layer).toBe("fence");
  });
  it("keeps out of the holes of an imported keep-in polygon", () => {
    const ring = (o: number) => [{ lat: o, lon: o }, { lat: o, lon: o + 1 }, { lat: o + 1, lon: o + 1 }];
    const zones = (id: string) => {
      useGeo.getState().set({ zones: [] });
      useImportTargets.getState().targets.find((t) => t.id === id)!.use(ring(1), [ring(2), ring(3)]);
      return useGeo.getState().zones.map((z) => [z.inclusion, z.points[0].lat]);
    };
    expect(zones("fence-in")).toEqual([[true, 1], [false, 2], [false, 3]]);
    expect(zones("fence-out")).toEqual([[false, 1]]);
  });
});
