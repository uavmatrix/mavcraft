// Connects the geofence editor to plan import: a .plan's fence and rally
// points load into it and save from it, and an imported polygon can become a
// keep-in or keep-out zone. Imported for its side effects by the Plan view.
import type { LatLon, PlanFence, PlanFile, RallyPoint } from "./core";
import { loadFence, loadRally, placedZones, rallyIn, useGeo, type FenceZone } from "./geofence";
import { groundElevation } from "./offline";
import { planSinks, registerImportTarget } from "./planImport";

export function fenceToZones(f: PlanFence): FenceZone[] {
  return [
    ...f.polygons.map((p): FenceZone => ({ kind: "polygon", inclusion: p.inclusion, points: p.points.map(({ lat, lon }) => ({ lat, lon })), radius: 0 })),
    ...f.circles.map((c): FenceZone =>
      c.home ? { kind: "circle", inclusion: true, points: [], radius: c.radius, home: true } : { kind: "circle", inclusion: c.inclusion, points: [{ lat: c.lat, lon: c.lon }], radius: c.radius },
    ),
  ];
}

/** `zones` as placed on the map: a .plan has no circle around home, so other apps get it where home is now. */
export function zonesToFence(zones: FenceZone[]): PlanFence {
  return {
    polygons: zones.filter((z) => z.kind === "polygon").map((z) => ({ inclusion: z.inclusion, points: z.points })),
    circles: zones
      .filter((z) => z.kind === "circle" && (z.points[0] || z.home))
      .map((z) => ({ inclusion: z.inclusion, lat: z.points[0]?.lat ?? 0, lon: z.points[0]?.lon ?? 0, radius: z.radius, ...(z.home ? { home: true } : {}) })),
  };
}

/**
 * Whether an opened file's fence and rally points replace the ones here. A
 * .plan without any does too when the ones here were never written to the
 * vehicle: they belong to the plan before, and would be saved into this one.
 * What the vehicle has stays on the map.
 */
export function replacesGeo(f: PlanFile): { fence: boolean; rally: boolean } {
  const g = useGeo.getState();
  return {
    fence: f.fence.polygons.length + f.fence.circles.length > 0 || !!f.fence.ret || (!!f.whole && g.fenceDirty && (g.zones.length > 0 || !!g.ret)),
    rally: f.rally.length > 0 || (!!f.whole && g.rallyDirty && g.rally.length > 0),
  };
}

/** Rally points for a .plan, which has them above home: with the ground under those measured from it, where it is known. */
export function rallyForFile(points: RallyPoint[] = [], ground: (lat: number, lon: number) => Promise<number | null> = groundElevation): Promise<RallyPoint[]> {
  return Promise.all(points.map(async (p) => (p.frame === 10 ? { ...p, ground: await ground(p.lat, p.lon).catch(() => null) } : p)));
}

planSinks.fence = {
  load: (f) => loadFence(fenceToZones(f), f.ret ?? null),
  save: () => {
    const { ret } = useGeo.getState();
    return { ...zonesToFence(placedZones()), ...(ret ? { ret } : {}) };
  },
};
planSinks.rally = { load: (pts) => loadRally(pts.map((p) => rallyIn({ lat: p.lat, lon: p.lon, alt: p.alt }, p.frame))), save: () => useGeo.getState().rally };

for (const inclusion of [true, false]) {
  registerImportTarget({
    id: inclusion ? "fence-in" : "fence-out",
    labelKey: inclusion ? "planImport.asFenceIn" : "planImport.asFenceOut",
    accepts: "polygon",
    // Holes in a place to stay in are places to keep out of. In a keep-out
    // zone they would be free, which a fence can't say: all of it stays closed.
    holes: inclusion,
    use: (points, holes = []) => {
      const g = useGeo.getState();
      const zone = (inclusion: boolean, points: LatLon[]): FenceZone => ({ kind: "polygon", inclusion, points, radius: 0 });
      const out = inclusion ? holes.map((h) => zone(false, h)) : [];
      g.set({ zones: [...g.zones, zone(inclusion, points), ...out], fenceDirty: true, layer: "fence", sel: null });
    },
  });
}
