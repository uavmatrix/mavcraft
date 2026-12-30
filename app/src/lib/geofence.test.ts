import { newWaypoint } from "./mission";
import { describe, expect, it } from "vitest";
import {
  breachAt,
  legBreaches,
  deletePickedGeo,
  fenceHome,
  geoClickAt,
  useGeo,
  FENCE_CMD,
  RALLY_CMD,
  fenceProblems,
  fenceToItems,
  fileKind,
  geoFileItems,
  fenceUnion,
  homeBreach,
  insertIndex,
  itemsToFence,
  itemsToRally,
  markWritten,
  newZone,
  placeZones,
  polygonArea,
  openGeoItems,
  rallyToItems,
  selfIntersects,
  updateZone,
  type FenceZone,
} from "./geofence";
import { fenceToZones, zonesToFence } from "./geofenceImport";

const home = { lat: 59.9, lon: 10.7 };

describe("fence items", () => {
  it("round-trips polygons, circles and the return point", () => {
    const zones: FenceZone[] = [
      newZone("polygon", true, home, 400),
      newZone("circle", false, { lat: 59.901, lon: 10.701 }, 100),
      {
        kind: "polygon",
        inclusion: false,
        points: newZone("polygon", true, home, 50).points.slice(0, 3),
        radius: 0,
      },
    ];
    const items = fenceToItems(zones, { lat: 59.89, lon: 10.69 });
    expect(items).toHaveLength(1 + 4 + 1 + 3);
    expect(items.map((i) => i.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(items[0].command).toBe(FENCE_CMD.RETURN_POINT);
    expect(items[1].command).toBe(FENCE_CMD.POLYGON_INCLUSION);
    expect(items[1].param1).toBe(4);
    expect(items[5].command).toBe(FENCE_CMD.CIRCLE_EXCLUSION);
    expect(items[5].param1).toBe(50);
    expect(items[6].param1).toBe(3);
    const back = itemsToFence(items);
    expect(back.skipped).toBe(0);
    expect(back.ret).toEqual({ lat: 59.89, lon: 10.69 });
    expect(back.zones).toEqual(zones);
  });

  it("splits two neighbouring polygons of the same kind by their vertex count", () => {
    const a = newZone("polygon", true, home, 100);
    const b = newZone("polygon", true, { lat: 59.91, lon: 10.71 }, 100);
    const back = itemsToFence(fenceToItems([a, b])).zones;
    expect(back).toHaveLength(2);
    expect(back[1].points[0]).toEqual(b.points[0]);
  });

  it("skips items that are not fence items", () => {
    const items = fenceToItems([newZone("circle", true, home, 100)]);
    items.push({ ...items[0], command: 16 });
    expect(itemsToFence(items).skipped).toBe(1);
  });
});

describe("rally items", () => {
  it("keep what their altitude is measured from", () => {
    // As ArduPilot sends them: above sea level, above home, above the ground.
    const read = [0, 3, 10, 5, 6, 11].map((frame, i) => ({ ...rallyToItems([{ ...home, alt: 600 }])[0], seq: i, frame }));
    const pts = itemsToRally(read);
    expect(pts.map((p) => p.frame)).toEqual([0, undefined, 10, 0, undefined, 10]);
    expect(rallyToItems(pts).map((it) => [it.frame, it.z])).toEqual([
      [0, 600],
      [3, 600],
      [10, 600],
      [0, 600],
      [3, 600],
      [10, 600],
    ]);
  });

  it("round-trips with relative altitude", () => {
    const pts = [
      { lat: 59.9, lon: 10.7, alt: 30 },
      { lat: 59.91, lon: 10.71, alt: 45 },
    ];
    const items = rallyToItems(pts);
    expect(items[1]).toMatchObject({
      seq: 1,
      command: RALLY_CMD,
      frame: 3,
      z: 45,
    });
    expect(itemsToRally(items)).toEqual(pts);
  });
});

describe("file kind", () => {
  it("saves a list after a home row, as Mission Planner does, which drops the first row it reads", () => {
    const zone = newZone("polygon", true, home, 100);
    const file = geoFileItems(fenceToItems([zone]), home);
    expect(file[0]).toMatchObject({ seq: 0, frame: 0, command: 16, x: home.lat, y: home.lon });
    expect(file.map((it) => it.seq)).toEqual(file.map((_, i) => i));
    expect(itemsToFence(file.slice(1)).zones).toEqual([zone]);
    expect(itemsToFence(file)).toMatchObject({ zones: [zone], skipped: 0 });
    expect(geoFileItems([], null)[0]).toMatchObject({ x: 0, y: 0 });
  });

  it("opens a fence or rally file in its own list and leaves a mission alone", () => {
    useGeo.setState({ layer: "mission", zones: [], ret: null, rally: [], fenceDirty: false, rallyDirty: false, sel: null });
    expect(openGeoItems([newWaypoint(0, 59, 10, 0, 0), newWaypoint(1, 59, 10, 30)])).toBeNull();
    expect(useGeo.getState().layer).toBe("mission");
    const pts = [{ ...home, alt: 20 }];
    expect(openGeoItems(geoFileItems(rallyToItems(pts), home))).toEqual({ layer: "rally", skipped: 0 });
    expect(useGeo.getState()).toMatchObject({ layer: "rally", rally: pts, rallyDirty: true, fenceDirty: false });
    const zone = newZone("circle", false, home, 60);
    expect(openGeoItems(geoFileItems(fenceToItems([zone]), home))?.layer).toBe("fence");
    expect(useGeo.getState()).toMatchObject({ layer: "fence", zones: [zone], fenceDirty: true });
    useGeo.setState({ layer: "mission", zones: [], rally: [], fenceDirty: false, rallyDirty: false });
  });

  it("tells fence, rally and mission files apart", () => {
    expect(fileKind(fenceToItems([newZone("circle", true, home, 100)]))).toBe("fence");
    expect(fileKind(rallyToItems([{ ...home, alt: 20 }]))).toBe("rally");
    expect(
      fileKind([
        {
          seq: 0,
          frame: 0,
          command: 16,
          param1: 0,
          param2: 0,
          param3: 0,
          param4: 0,
          x: 1,
          y: 2,
          z: 0,
        },
      ]),
    ).toBe("mission");
  });
});

describe("geometry", () => {
  it("finds crossing edges", () => {
    const sq = newZone("polygon", true, home, 200).points;
    expect(selfIntersects(sq)).toBe(false);
    const bow = [sq[0], sq[2], sq[1], sq[3]];
    expect(selfIntersects(bow)).toBe(true);
    expect(fenceProblems([{ kind: "polygon", inclusion: true, points: bow, radius: 0 }])).toEqual([{ zone: 0, key: "crossing" }]);
  });

  it("measures a 200 m square", () => {
    expect(polygonArea(newZone("polygon", true, home, 200).points)).toBeCloseTo(40_000, -2);
  });

  it("flags too few points and a zero radius", () => {
    expect(
      fenceProblems([
        { kind: "polygon", inclusion: true, points: [home, home], radius: 0 },
        { kind: "circle", inclusion: true, points: [home], radius: 0 },
      ]).map((p) => p.key),
    ).toEqual(["fewPoints", "noRadius"]);
  });

  it("inserts a clicked vertex on the nearest edge", () => {
    const sq = newZone("polygon", true, home, 200).points; // NW, NE, SE, SW
    const eastEdge = { lat: home.lat, lon: sq[1].lon + 0.0001 };
    expect(insertIndex(sq, eastEdge)).toBe(2);
    const westEdge = { lat: home.lat, lon: sq[0].lon - 0.0001 };
    expect(insertIndex(sq, westEdge)).toBe(4);
  });

  it("warns when home is outside the keep-in zone or inside a keep-out zone", () => {
    const keepIn = newZone("circle", true, home, 200);
    expect(homeBreach([keepIn], home, false)).toBeNull();
    expect(homeBreach([keepIn], { lat: 59.91, lon: 10.7 }, false)).toBe("outside");
    expect(homeBreach([keepIn, newZone("polygon", false, home, 50)], home, false)).toBe("outside");
    expect(homeBreach([keepIn], null, false)).toBeNull();
  });
  it("wants home inside every keep-in zone, unless the vehicle allows their union", () => {
    const zones = [newZone("circle", true, home, 200), newZone("polygon", true, { lat: 59.91, lon: 10.7 }, 200)];
    expect(homeBreach(zones, home, false)).toBe("overlap");
    expect(homeBreach(zones, home, true)).toBeNull();
    expect(homeBreach(zones, { lat: 59.95, lon: 10.7 }, true)).toBe("outside");
    expect(homeBreach([zones[0], newZone("polygon", true, home, 400)], home, false)).toBeNull();
    // FENCE_OPTIONS bit 1, ArduPilot only.
    expect([fenceUnion("ardupilot", undefined), fenceUnion("ardupilot", 1), fenceUnion("ardupilot", 3), fenceUnion("px4", 2)]).toEqual([false, false, true, false]);
  });
});

describe("geoClickAt (a Plan map click, 2D or 3D)", () => {
  it("leaves the click to the mission when the plan list is open", () => {
    useGeo.setState({ layer: "mission", zones: [], rally: [], sel: null });
    expect(geoClickAt(1, 2)).toBe(false);
  });
  it("adds a rally point while the rally list is open", () => {
    useGeo.setState({ layer: "rally", rally: [], sel: null });
    expect(geoClickAt(1, 2)).toBe(true);
    expect(useGeo.getState().rally.map((r) => [r.lat, r.lon])).toEqual([[1, 2]]);
    expect(useGeo.getState().sel).toEqual({ kind: "rally", i: 0 });
  });
  it("adds a corner on the selected polygon's nearest edge", () => {
    const pts = [
      { lat: 0, lon: 0 },
      { lat: 0, lon: 1 },
      { lat: 1, lon: 1 },
      { lat: 1, lon: 0 },
    ];
    useGeo.setState({ layer: "fence", zones: [{ kind: "polygon", inclusion: true, points: pts, radius: 0 }], sel: { kind: "zone", i: 0 } });
    expect(geoClickAt(-0.1, 0.5)).toBe(true);
    expect(useGeo.getState().zones[0].points[1]).toEqual({ lat: -0.1, lon: 0.5 });
  });
});

describe("a circle around home", () => {
  const zone: FenceZone = { kind: "circle", inclusion: true, points: [], radius: 300, home: true };
  const away = { lat: 59.95, lon: 10.7 };

  it("goes to the vehicle and into a file without a place, and comes back", () => {
    const items = fenceToItems([zone, newZone("circle", false, home, 50)]);
    expect(items[0]).toMatchObject({ seq: 0, command: 5005, param1: 300, x: 0, y: 0 });
    const back = itemsToFence(items);
    expect(back.skipped).toBe(0);
    expect(back.zones[0]).toEqual(zone);
    expect(fileKind(items)).toBe("fence");
  });

  it("is placed where home is, and says nothing while that isn't known", () => {
    expect(breachAt([zone], away, false)).toBeNull();
    const placed = placeZones([zone], home);
    expect(placed[0].points).toEqual([home]);
    expect(breachAt(placed, away, false)).toBe("outside");
    expect(homeBreach(placed, home, false)).toBeNull();
    const others = [newZone("circle", true, home, 50)];
    expect(placeZones(others, away)).toBe(others);
  });

  it("takes home from the vehicle, else from the plan", () => {
    const t = { has_home: true, home_lat: 1, home_lon: 2 };
    const mission = fenceToItems([newZone("circle", true, home, 50)]);
    expect(fenceHome({ t, mission })).toEqual({ lat: 1, lon: 2 });
    expect(fenceHome({ t: { ...t, has_home: false }, mission })).toEqual(home);
    expect(fenceHome({ t: null, mission: [] })).toBeNull();
  });

  it("keeps no centre when its radius is changed on the map", () => {
    useGeo.setState({ zones: [zone] });
    updateZone(0, { ...placeZones([zone], home)[0], radius: 120 });
    expect(useGeo.getState().zones[0]).toEqual({ ...zone, radius: 120 });
  });

  it("is a plain circle for other apps in a .plan, and ours again when read back", () => {
    const f = zonesToFence(placeZones([zone], home));
    expect(f.circles).toEqual([{ inclusion: true, ...home, radius: 300, home: true }]);
    expect(fenceToZones(f)).toEqual([zone]);
    // Saved while home isn't known: kept all the same.
    expect(fenceToZones(zonesToFence([zone]))).toEqual([zone]);
  });
});

describe("the return point", () => {
  it("goes when the last zone is deleted, so it can't end up in the next fence", () => {
    const ret = { lat: 1, lon: 2 };
    useGeo.setState({ zones: [newZone("circle", true, home, 200), newZone("circle", false, home, 50)], ret });
    updateZone(1, null);
    expect(useGeo.getState().ret).toEqual(ret);
    updateZone(0, null);
    expect(useGeo.getState()).toMatchObject({ zones: [], ret: null });
  });
});

describe("the Delete key", () => {
  it("deletes the picked zone or rally point, never one of the layer that isn't open", () => {
    const [a, b] = [newZone("circle", true, home, 200), newZone("circle", false, home, 50)];
    const rally = [{ ...home, alt: 50 }];
    useGeo.setState({ layer: "fence", zones: [a, b], rally, sel: { kind: "zone", i: 1 }, fenceDirty: false, rallyDirty: false });
    expect(deletePickedGeo()).toBe(true);
    expect(useGeo.getState()).toMatchObject({ zones: [a], rally, sel: null, fenceDirty: true, rallyDirty: false });
    // Nothing picked: still not a key for the mission's rows.
    expect(deletePickedGeo()).toBe(true);
    expect(useGeo.getState().zones).toEqual([a]);
    useGeo.setState({ layer: "rally", sel: { kind: "rally", i: 0 } });
    expect(deletePickedGeo()).toBe(true);
    expect(useGeo.getState()).toMatchObject({ zones: [a], rally: [], sel: null, rallyDirty: true });
    useGeo.setState({ layer: "mission", sel: { kind: "zone", i: 0 } });
    expect(deletePickedGeo()).toBe(false);
    expect(useGeo.getState().zones).toEqual([a]);
  });
});

describe("markWritten", () => {
  const start = () => {
    useGeo.setState({ zones: [newZone("circle", true, home, 200)], ret: null, rally: [{ ...home, alt: 50 }], fenceDirty: true, rallyDirty: true });
    return useGeo.getState();
  };
  it("clears the mark when nothing changed during the write", () => {
    const sent = start();
    markWritten("fence", sent);
    expect(useGeo.getState()).toMatchObject({ fenceDirty: false, rallyDirty: true });
    markWritten("rally", sent);
    expect(useGeo.getState().rallyDirty).toBe(false);
  });
  it("keeps the mark for edits made during the write", () => {
    let sent = start();
    useGeo.setState({ zones: [...sent.zones, newZone("circle", false, home, 50)] });
    markWritten("fence", sent);
    expect(useGeo.getState().fenceDirty).toBe(true);
    sent = start();
    useGeo.setState({ ret: home });
    markWritten("fence", sent);
    expect(useGeo.getState().fenceDirty).toBe(true);
    useGeo.setState({ rally: [] });
    markWritten("rally", sent);
    expect(useGeo.getState().rallyDirty).toBe(true);
  });
});

describe("legBreaches", () => {
  const p = (n: number, e: number) => ({ lat: 60 + n / 111_320, lon: 10 + e / (111_320 * Math.cos((60 * Math.PI) / 180)) });
  const poly = (inclusion: boolean, ...c: [number, number][]) => ({ kind: "polygon" as const, inclusion, points: c.map(([n, e]) => p(n, e)), radius: 0 });
  const circle = (inclusion: boolean, n: number, e: number, radius: number) => ({ kind: "circle" as const, inclusion, points: [p(n, e)], radius });
  it("finds a keep-out zone between two points that are both outside it", () => {
    expect(legBreaches([circle(false, 500, 0, 20)], p(0, 0), p(1000, 0), false)).toBe(true);
    expect(legBreaches([poly(false, [490, -10], [490, 10], [510, 10], [510, -10])], p(0, 0), p(1000, 0), false)).toBe(true);
    expect(legBreaches([circle(false, 500, 25, 20)], p(0, 0), p(1000, 0), false)).toBe(false);
    // Past the end of the leg, not on it.
    expect(legBreaches([circle(false, 1100, 0, 20)], p(0, 0), p(1000, 0), false)).toBe(false);
  });
  it("finds the way across the notch of a keep-in zone", () => {
    const u = poly(true, [0, 0], [0, 300], [300, 300], [300, 200], [100, 200], [100, 100], [300, 100], [300, 0]);
    expect(legBreaches([u], p(200, 50), p(200, 250), false)).toBe(true);
    expect(legBreaches([u], p(50, 50), p(50, 250), false)).toBe(false);
  });
  it("wants the whole way in one of two zones that overlap, in both of them without their union", () => {
    const two = [circle(true, 0, 0, 100), circle(true, 150, 0, 100)];
    expect(legBreaches(two, p(0, 0), p(150, 0), true)).toBe(false);
    expect(legBreaches(two, p(0, 0), p(150, 0), false)).toBe(true);
    expect(legBreaches([two[0], circle(true, 250, 0, 100)], p(0, 0), p(250, 0), true)).toBe(true);
  });
  it("lets a leg run along the edge, and a point stand still", () => {
    const square = (inclusion: boolean) => [poly(inclusion, [0, 0], [0, 100], [100, 100], [100, 0])];
    for (const e of [0, 100]) {
      expect(legBreaches(square(false), p(-50, e), p(200, e), false)).toBe(false);
      expect(legBreaches(square(false), p(e, -50), p(e, 200), false)).toBe(false);
      expect(legBreaches(square(true), p(0, e), p(100, e), false)).toBe(false);
      expect(legBreaches(square(true), p(e, 0), p(e, 100), false)).toBe(false);
    }
    // 2 m over it is.
    expect(legBreaches(square(false), p(-50, 2), p(200, 2), false)).toBe(true);
    expect(legBreaches(square(true), p(0, -2), p(100, -2), false)).toBe(true);
    expect(legBreaches([circle(true, 0, 0, 100)], p(10, 0), p(10, 0), false)).toBe(false);
  });
});
