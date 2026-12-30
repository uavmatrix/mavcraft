import { describe, expect, it } from "vitest";
import { AIRSPACE_DEFAULTS, airportRankFor, airspaceTitle, checkMission, contains, limitsText, missionBbox, missionPath, nearAirports, sameAirspace, samplePath, shown, worst, type Airport, type Airspace, type Category, type Limit } from "./airspace";
import type { MissionItem } from "./core";
import { CMD, FRAME_GLOBAL, FRAME_RELATIVE } from "./mission";

const FT = 0.3048;
const gnd: Limit = { m: 0, datum: "gnd", text: "GND" };
const ft = (v: number, datum: Limit["datum"] = "msl"): Limit => ({ m: v * FT, datum, text: `${v} ft${datum === "gnd" ? " AGL" : ""}` });

/** A box from (lat0, lon0) to (lat1, lon1). */
function box(id: string, category: Category, lat0: number, lon0: number, lat1: number, lon1: number, lower = gnd, upper = ft(2500), kind = "R"): Airspace {
  return {
    id,
    name: id.toUpperCase(),
    kind,
    class: null,
    category,
    lower,
    upper,
    rings: [[[lat0, lon0], [lat0, lon1], [lat1, lon1], [lat1, lon0]]],
    bbox: [lat0, lon0, lat1, lon1],
    source: "test",
  };
}

const item = (seq: number, command: number, x: number, y: number, z: number, frame = FRAME_RELATIVE): MissionItem => ({ seq, frame, command, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z });

/** Home at 60.0, 10.0, 100 m AMSL; takeoff; east along 60.0; back home. */
function mission(alt = 50): MissionItem[] {
  return [
    item(0, CMD.NAV_WAYPOINT, 60.0, 10.0, 100, FRAME_GLOBAL),
    item(1, CMD.NAV_TAKEOFF, 0, 0, alt),
    item(2, CMD.NAV_WAYPOINT, 60.0, 10.02, alt),
    item(3, CMD.NAV_WAYPOINT, 60.0, 10.04, alt),
    item(4, CMD.NAV_RETURN_TO_LAUNCH, 0, 0, 0),
  ];
}

describe("airspace mission check", () => {
  it("builds the flown path with heights", () => {
    const p = missionPath(mission(), 100);
    expect(p.map((x) => x.seq)).toEqual([0, 1, 2, 3, 4, 4]);
    expect(p[1]).toMatchObject({ lat: 60.0, lon: 10.0, amsl: 150, agl: 50 });
    expect(p[3]).toMatchObject({ lon: 10.04, amsl: 150 });
    // RTL: back home at its height, then down.
    expect(p[4]).toMatchObject({ lon: 10.0, amsl: 150, agl: 50 });
    expect(p[5]).toMatchObject({ amsl: 100, agl: 0 });
  });

  it("uses the ground under each row for AGL", () => {
    // The ground rises 40 m at row 3.
    const p = missionPath(mission(), 100, (_lat, lon) => (lon > 10.03 ? 140 : 100));
    expect(p[3]).toMatchObject({ amsl: 150, agl: 10 });
  });

  it("counts the hills and valleys between two rows", () => {
    // Row 2 to row 3 crosses a valley 250 m deep; the rows themselves are on level ground.
    const valley = (lon: number) => (Math.abs(lon - 10.03) < 0.004 ? -150 : 100);
    const at = (items: MissionItem[], ground: (lon: number) => number) => {
      const path = missionPath(items, 100, (_lat, lon) => ground(lon));
      return { path, ground: samplePath(path).map((p) => ground(p.lon)) };
    };
    // From 700 ft over the ground up (213 m): flown at 50 m it is only in it over the valley.
    const shelf = box("shelf", "controlled", 59.99, 10.0, 60.01, 10.05, ft(700, "gnd"), ft(17999));
    const level = at(mission(50), valley);
    expect(checkMission(level.path, [shelf])).toEqual([]);
    expect(checkMission(level.path, [shelf], undefined, level.ground)).toMatchObject([{ from: 3, to: 4, heightKnown: true }]);
    // Terrain following goes down with it, so not there, but over a hill up into airspace that starts above sea level.
    const follow = (ground: (lon: number) => number) => at(mission(50).map((it) => (it.seq === 3 ? { ...it, frame: 10 } : it)).slice(0, 4), ground);
    const low = follow(valley);
    expect(checkMission(low.path, [shelf], undefined, low.ground)).toEqual([]);
    const hill = follow((lon) => (Math.abs(lon - 10.03) < 0.004 ? 300 : 100));
    const tma = box("tma", "controlled", 59.99, 10.0, 60.01, 10.05, { m: 300, datum: "msl", text: "300 m" }, ft(17999));
    expect(checkMission(hill.path, [tma])).toEqual([]);
    expect(checkMission(hill.path, [tma], undefined, hill.ground)).toMatchObject([{ from: 3, to: 3 }]);
  });

  it("puts the hills in the right place on the legs of a jump and on the way home", () => {
    // Rows 2 and 3 to the east, a jump from 3 back to 2, then home: a valley between 2 and 3, a hill between home and 2.
    const ground = (lon: number) => (Math.abs(lon - 10.03) < 0.004 ? -150 : Math.abs(lon - 10.01) < 0.004 ? 160 : 100);
    const m = mission(50);
    const items = [...m.slice(0, 3), { ...m[3], frame: 10 }, { ...item(4, CMD.DO_JUMP, 0, 0, 0), param1: 2, param2: 1 }, { ...m[4], seq: 5 }];
    const path = missionPath(items, 100, (_lat, lon) => ground(lon));
    const plain = samplePath(path);
    const s = samplePath(path, plain.map((p) => ground(p.lon)));
    expect(s.map((p) => [p.seq, p.lat, p.lon])).toEqual(plain.map((p) => [p.seq, p.lat, p.lon]));
    // Every point is as high over the ground as its height above the sea says, whichever of the two it keeps.
    for (const p of s) expect(p.amsl! - p.agl!).toBeCloseTo(ground(p.lon), 6);
    const over = (seq: number, lon: number) => s.filter((p) => p.seq === seq && Math.abs(p.lon - lon) < 0.001);
    // Row 3 follows the terrain down into the valley, the jump back and the way home go level over it.
    expect(over(3, 10.03)[0]).toMatchObject({ agl: 50, amsl: -100 });
    expect(over(4, 10.03)[0].agl).toBeCloseTo(300, 0);
    expect(over(5, 10.03)[0].agl).toBeCloseTo(300, 0);
    expect(over(5, 10.01)[0].agl).toBeCloseTo(-10, 0);
  });

  it("finds airspace the path crosses, with the rows", () => {
    const r = box("r1", "restricted", 59.99, 10.015, 60.01, 10.025);
    const far = box("far", "restricted", 61, 11, 61.1, 11.1);
    const c = checkMission(missionPath(mission(), 100), [far, r]);
    expect(c).toHaveLength(1);
    // Out over it on row 2, and back over it on the RTL (row 4).
    expect(c[0]).toMatchObject({ from: 2, to: 4, heightKnown: true });
    expect(c[0].airspace.id).toBe("r1");
  });

  it("flies under a floor and over a ceiling", () => {
    const tma = box("tma", "controlled", 59.99, 10.015, 60.01, 10.025, ft(1500), ft(9500), "TMA");
    const low = box("low", "danger", 59.99, 10.015, 60.01, 10.025, gnd, ft(100, "gnd"), "D");
    const p = missionPath(mission(50), 100);
    // 150 m AMSL is under the TMA's 457 m floor and over the 30 m AGL ceiling.
    expect(checkMission(p, [tma, low])).toEqual([]);
    // At 400 m above home (500 m AMSL) it is inside the TMA.
    expect(checkMission(missionPath(mission(400), 100), [tma, low]).map((x) => x.airspace.id)).toEqual(["tma"]);
  });

  it("counts a path below the terrain as on the ground", () => {
    // The ground under rows 2-3 is 200 m higher than home: the climb of 50 m
    // doesn't clear it, so the path is at ground level in a GND airspace.
    const low = box("low", "danger", 59.99, 10.015, 60.01, 10.025, gnd, ft(100, "gnd"), "D");
    const p = missionPath(mission(50), 100, (_lat, lon) => (lon > 10.01 ? 300 : 100));
    expect(checkMission(p, [low]).map((x) => x.airspace.id)).toEqual(["low"]);
  });

  it("counts unknown heights as inside", () => {
    const tma = box("tma", "controlled", 59.99, 10.015, 60.01, 10.025, ft(1500), ft(9500), "TMA");
    const relHome = mission();
    relHome[0] = { ...relHome[0], frame: FRAME_RELATIVE, z: 0 };
    const c = checkMission(missionPath(relHome, null), [tma]);
    expect(c).toHaveLength(1);
    expect(c[0].heightKnown).toBe(false);
  });

  it("a camera target inside airspace is not flying into it", () => {
    const zone = box("z", "prohibited", 60.05, 10.0, 60.06, 10.05, gnd, ft(9500), "P");
    const m = mission(50);
    const roi = { ...m[2], command: 195, x: 60.055, y: 10.02 };
    const p = missionPath([...m.slice(0, 3), roi, ...m.slice(3)], 100);
    expect(checkMission(p, [zone])).toEqual([]);
  });

  it("checks a plan made with no drone, which has no home yet", () => {
    const m = mission(50);
    m[0] = { ...m[0], x: 0, y: 0, z: 0 };
    const p = missionPath(m, null);
    expect(p.map((x) => [x.seq, x.amsl, x.agl])).toEqual([[2, null, null], [3, null, null]]);
    const zone = box("z", "prohibited", 59.99, 10.025, 60.01, 10.035, gnd, ft(9500), "P");
    // The route is measured from a home that isn't known, so every limit but "from the ground up" is a maybe.
    expect(checkMission(p, [zone])).toMatchObject([{ airspace: { id: "z" }, from: 3, heightKnown: false }]);
    expect(checkMission(p, [box("low", "prohibited", 59.99, 10.025, 60.01, 10.035, gnd, { m: 30, datum: "gnd", text: "30 m" }, "P")])).toMatchObject([{ airspace: { id: "low" }, heightKnown: false }]);
    // Rows above the ground don't need a home.
    const agl = missionPath(m.map((x, i) => (i ? { ...x, frame: 10 } : x)), null);
    expect(checkMission(agl, [box("low", "prohibited", 59.99, 10.025, 60.01, 10.035, gnd, { m: 30, datum: "gnd", text: "30 m" }, "P")])).toEqual([]);
  });

  it("comes home on a Return at the vehicle's return height, not at the height it has", () => {
    const m = mission(30);
    const at = (alt: number | null, slope = false) => missionPath(m, 100, () => 100, { ret: { alt, slope }, level: true }).map((x) => [x.seq, x.lon, x.amsl, x.agl]).slice(3);
    // Up where it is, then level (ArduCopter RTL_ALT, PX4 RTL_RETURN_ALT).
    expect(at(60)).toEqual([[3, 10.04, 130, 30], [4, 10.04, 160, 60], [4, 10.0, 160, 60], [4, 10.0, 100, 0]]);
    // Higher already, or told to keep its height.
    expect(at(20)).toEqual([[3, 10.04, 130, 30], [4, 10.0, 130, 30], [4, 10.0, 100, 0]]);
    expect(at(null)).toEqual(at(20));
    // A plane flies straight to its RTL altitude, up or down.
    expect(at(60, true)).toEqual([[3, 10.04, 130, 30], [4, 10.0, 160, 60], [4, 10.0, 100, 0]]);
    expect(at(20, true)).toEqual([[3, 10.04, 130, 30], [4, 10.0, 120, 20], [4, 10.0, 100, 0]]);
    // The zone starts at 50 m over the ground: the route stays under it, the way home doesn't.
    const zone = box("ctr", "controlled", 59.99, 10.015, 60.01, 10.025, { m: 50, datum: "gnd", text: "50 m AGL" }, ft(3000), "CTR");
    expect(checkMission(missionPath(m, 100, () => 100, { ret: { alt: 15, slope: false }, level: true }), [zone])).toEqual([]);
    expect(checkMission(missionPath(m, 100, () => 100, { ret: { alt: 60, slope: false }, level: true }), [zone])).toMatchObject([{ from: 4, to: 4, heightKnown: true }]);
    // On the ground after a landing: no climb.
    const landed = [...m.slice(0, 3), item(3, CMD.NAV_LAND, 60.0, 10.04, 0), item(4, CMD.NAV_RETURN_TO_LAUNCH, 0, 0, 0)];
    expect(missionPath(landed, 100, () => 100, { ret: { alt: 60, slope: false }, level: true }).at(-2)).toMatchObject({ seq: 4, amsl: 100, agl: 0 });
  });

  it("flies a copter level to its Land row and down over it, where a plane glides down to it", () => {
    const m = [...mission(80).slice(0, 3), item(3, CMD.NAV_LAND, 60.0, 10.04, 0)];
    const path = (level: boolean) => missionPath(m, 100, () => 100, { ret: null, level });
    expect(path(true).slice(3).map((x) => [x.seq, x.lon, x.amsl, x.agl])).toEqual([[3, 10.04, 180, 80], [3, 10.04, 100, 0]]);
    expect(path(false).slice(3).map((x) => [x.seq, x.lon, x.amsl, x.agl])).toEqual([[3, 10.04, 100, 0]]);
    // 60 m over the ground and up, over the last third of the way.
    const zone = box("ctr", "controlled", 59.99, 10.033, 60.01, 10.036, { m: 60, datum: "gnd", text: "60 m AGL" }, ft(3000), "CTR");
    expect(checkMission(path(true), [zone])).toMatchObject([{ from: 3, to: 3 }]);
    expect(checkMission(path(false), [zone])).toEqual([]);
    // Also where a jump leads to it: level from the jump's height, then down.
    const jump = [...mission(80).slice(0, 3), { ...item(3, CMD.DO_JUMP, 0, 0, 0, 2), param1: 5, param2: 1 }, item(4, CMD.NAV_WAYPOINT, 60.01, 10.02, 30), item(5, CMD.NAV_LAND, 60.0, 10.04, 0)];
    expect(missionPath(jump, 100, () => 100, { ret: null, level: true }).slice(-3).map((x) => [x.seq, x.lon, x.amsl, x.agl])).toEqual([[3, 10.02, 180, 80], [3, 10.04, 180, 80], [3, 10.04, 100, 0]]);
  });

  it("a VTOL take-off climbs on the spot, a VTOL landing ends on the ground, a package drop goes down and up again", () => {
    const m = [mission()[0], item(1, 84, 0, 0, 50), item(2, 94, 60.0, 10.02, 0), item(3, 85, 60.0, 10.04, 30)];
    const p = missionPath(m, 100, (_lat, lon) => (lon > 10.01 ? 120 : 100));
    expect(p.map((x) => [x.seq, x.lon, x.amsl, x.agl])).toEqual([
      [0, 10.0, 100, 0],
      [1, 10.0, 150, 50],
      [2, 10.02, 150, 30],
      [2, 10.02, 120, 0],
      [2, 10.02, 150, 30],
      // Level to the landing, then down.
      [3, 10.04, 150, 30],
      [3, 10.04, 120, 0],
    ]);
  });

  it("finds a zone a package drop descends through, below the route and above the ground", () => {
    const m = [mission()[0], item(1, 22, 0, 0, 100), item(2, 94, 60.0, 10.02, 0), item(3, 16, 60.0, 10.04, 100)];
    const mid = box("mid", "danger", 59.99, 10.015, 60.01, 10.025, ft(330 + 30), ft(330 + 100), "D");
    expect(checkMission(missionPath(m, 100, () => 100), [mid]).map((x) => [x.airspace.id, x.from, x.to])).toEqual([["mid", 2, 2]]);
  });

  it("skips airspace the filter leaves out", () => {
    const o = box("o", "other", 59.99, 10.015, 60.01, 10.025);
    expect(checkMission(missionPath(mission(), 100), [o], (a) => shown(a, AIRSPACE_DEFAULTS))).toEqual([]);
  });

  it("warns near airports, not heliports", () => {
    const ap = (ident: string, kind: Airport["kind"], lat: number, lon: number): Airport => ({ ident, name: ident, kind, lat, lon, elev_m: null, iata: "", country: "NO" });
    const list = [ap("NEAR", "small", 60.03, 10.04), ap("HELI", "heliport", 60.0, 10.02), ap("FAR", "large", 60.2, 10.04)];
    const n = nearAirports(missionPath(mission(), 100), list, 5);
    expect(n.map((x) => x.airport.ident)).toEqual(["NEAR"]);
    expect(n[0].distM).toBeGreaterThan(3000);
    expect(n[0].distM).toBeLessThan(3500);
    expect(n[0].from).toBe(3);
    expect(nearAirports(missionPath(mission(), 100), list, 0)).toEqual([]);
  });

  it("pads the mission's box", () => {
    const b = missionBbox(mission(), 1000)!;
    expect(b[0]).toBeCloseTo(60.0 - 1000 / 111_320, 6);
    expect(b[3]).toBeGreaterThan(10.04 + 0.017);
    expect(missionBbox([])).toBeNull();
  });
});

describe("a jump in the plan", () => {
  // Out along 60.0, north, back west along 60.01; the jump goes from there straight to row 2.
  const plan = (repeat: number) => [
    ...mission().slice(0, 4),
    item(4, CMD.NAV_WAYPOINT, 60.02, 10.04, 50),
    { ...item(5, CMD.DO_JUMP, 0, 0, 0), param1: 2, param2: repeat },
    item(6, CMD.NAV_WAYPOINT, 60.02, 10.06, 50),
  ];
  const between = box("p1", "prohibited", 60.008, 10.028, 60.012, 10.032);

  it("finds airspace the vehicle crosses only on its way back", () => {
    expect(checkMission(missionPath(plan(2), 100), [between])).toEqual([{ airspace: between, from: 5, to: 5, heightKnown: true }]);
    expect(checkMission(missionPath(plan(-1), 100), [between])).toHaveLength(1);
    expect(checkMission(missionPath(plan(0), 100), [between])).toEqual([]);
  });

  it("doesn't join the way back to the end of the route", () => {
    const end = box("p2", "prohibited", 60.019, 10.049, 60.021, 10.052);
    expect(checkMission(missionPath(plan(2).slice(0, 6), 100), [end])).toEqual([]);
  });
});

describe("airspace display", () => {
  it("contains respects holes", () => {
    const a = box("a", "restricted", 0, 0, 1, 1);
    a.rings.push([[0.4, 0.4], [0.4, 0.6], [0.6, 0.6], [0.6, 0.4]]);
    expect(contains(a, 0.2, 0.2)).toBe(true);
    expect(contains(a, 0.5, 0.5)).toBe(false);
    expect(contains(a, 2, 2)).toBe(false);
  });

  it("filters by category and floor", () => {
    const hi = box("hi", "controlled", 0, 0, 1, 1, ft(9500), ft(19500), "TMA");
    expect(shown(hi, AIRSPACE_DEFAULTS)).toBe(false);
    expect(shown(hi, { ...AIRSPACE_DEFAULTS, maxFloorM: 0 })).toBe(true);
    expect(shown(box("r", "restricted", 0, 0, 1, 1), { ...AIRSPACE_DEFAULTS, restricted: false })).toBe(false);
  });

  it("names and ranks", () => {
    const ctr = { ...box("c", "controlled", 0, 0, 1, 1, gnd, ft(2500), "CTR"), class: "D", name: "OSLO CTR" };
    expect(airspaceTitle(ctr)).toBe("CTR D · OSLO CTR");
    expect(airspaceTitle({ ...ctr, kind: "OTHER", class: "E", name: "" })).toBe("Class E");
    expect(limitsText(ctr)).toBe("GND – 2500 ft");
    expect(worst([{ airspace: ctr, from: 1, to: 1, heightKnown: true }, { airspace: box("p", "prohibited", 0, 0, 1, 1), from: 2, to: 2, heightKnown: true }])).toBe("prohibited");
    expect(airportRankFor(5)).toBe(3);
    expect(airportRankFor(12)).toBe(0);
  });
});

describe("sameAirspace", () => {
  const a = box("r1", "restricted", 60, 10, 60.1, 10.1);
  it("knows an unchanged area sent again", () => {
    expect(sameAirspace(a, structuredClone(a))).toBe(true);
  });
  it("sees a new outline, limit or kind under the same id", () => {
    expect(sameAirspace(a, box("r1", "restricted", 60, 10, 60.2, 10.1))).toBe(false);
    expect(sameAirspace(a, box("r1", "restricted", 60, 10, 60.1, 10.1, gnd, ft(4000)))).toBe(false);
    expect(sameAirspace(a, box("r1", "danger", 60, 10, 60.1, 10.1))).toBe(false);
  });
});
