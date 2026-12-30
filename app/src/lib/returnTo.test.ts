import { afterEach, describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { missionPath } from "./airspace";
import { useGeo } from "./geofence";
import { destination } from "./geo";
import { newWaypoint } from "./mission";
import { missionStats, vehicleSpeeds } from "./missionStats";
import { rallyOverHome, rallyTaken, returnHeight, returnPlace, returnToKey, returnToRule } from "./returnTo";
import { useApp } from "./store";
import { computeProfile, returnFlight, type ReturnFlight } from "./terrainProfile";

const home = { lat: 47.26, lon: 11.34 };
/** A place `n` m north and `e` m east of home. */
const at = (n: number, e: number) => destination(home.lat, home.lon, (Math.atan2(e, n) * 180) / Math.PI, Math.hypot(n, e));
const rally = (n: number, e: number, alt = 90, frame?: number) => ({ ...at(n, e), alt, ...(frame === undefined ? {} : { frame }) });
const veh = (firmware: string, cls: string, params: Record<string, number> = {}) => ({ firmware, class: cls, vtol: false, params: Object.fromEntries(Object.entries(params).map(([k, value]) => [k, { value }])) });
const rtl: MissionItem = { ...newWaypoint(3, 0, 0, 0, 2), command: 20 };
const wp = (seq: number, n: number, e: number, z: number) => newWaypoint(seq, at(n, e).lat, at(n, e).lon, z);
const h = newWaypoint(0, home.lat, home.lon, 577, 0);

describe("the place a Return row takes the vehicle to", () => {
  const from = at(300, 300);
  it("ArduCopter: the closest rally point within 300 m, unless home is closer", () => {
    const [near, far] = [rally(200, 420), rally(-500, 0)];
    const to = returnToRule([far, near], veh("ardupilot", "copter"))!;
    expect(to(from, home)).toBe(near);
    expect(to(at(20, 0), home)).toBeNull(); // home is closer
    expect(returnToRule([rally(300, 700)], veh("ardupilot", "copter"))!(from, home)).toBeNull(); // 400 m away
    expect(returnToRule([rally(300, 700)], veh("ardupilot", "copter", { RALLY_LIMIT_KM: 1 }))!(from, home)).not.toBeNull();
    expect(returnToRule([rally(300, 750)], veh("ardupilot", "copter", { RALLY_LIMIT_KM: 0, RALLY_INCL_HOME: 0 }))!(at(300, 0), home)).not.toBeNull();
  });
  it("ArduPlane: a rally point within 5 km, also when home is closer", () => {
    const to = returnToRule([rally(2000, 0)], veh("ardupilot", "plane"))!;
    expect(to(at(100, 0), home)).not.toBeNull();
    expect(returnToRule([rally(6000, 0)], veh("ardupilot", "plane"))!(at(100, 0), home)).toBeNull();
    expect(returnToRule([rally(2000, 0)], veh("ardupilot", "plane", { RALLY_INCL_HOME: 1 }))!(at(100, 0), home)).toBeNull();
  });
  it("PX4: the closest of home and the rally points, not one at home, with RTL_TYPE 0", () => {
    expect(returnToRule([rally(900, 900)], veh("px4", "copter"))!(at(800, 800), home)).not.toBeNull();
    expect(returnToRule([rally(900, 900)], veh("px4", "copter"))!(at(300, 300), home)).toBeNull();
    expect(returnToRule([rally(5, 0)], veh("px4", "copter"))!(from, home)).toBeNull();
    expect(returnToRule([rally(900, 900)], veh("px4", "copter", { RTL_TYPE: 1 }))).toBeUndefined();
  });
  it("home without rally points, and on firmware whose rule isn't known", () => {
    expect(returnToRule([], veh("ardupilot", "copter"))).toBeUndefined();
    expect(returnToRule([rally(200, 420)], veh("inav", "copter"))).toBeUndefined();
  });
  it("counts the rally point's height as each autopilot does", () => {
    expect(returnHeight({ alt: 15, slope: false }, 90)).toBe(90); // ArduCopter: the higher
    expect(returnHeight({ alt: 120, slope: false }, 90)).toBe(120);
    expect(returnHeight({ alt: 100, slope: true }, 40)).toBe(40); // ArduPlane: its own
    expect(returnHeight({ alt: 60, slope: false, over: true }, 90)).toBe(150); // PX4: RTL_RETURN_ALT over it
    expect(returnHeight({ alt: 60, slope: false, over: true }, null)).toBe(60);
    expect(rallyOverHome(rally(0, 9, 90), null, null)).toBe(90);
    expect(rallyOverHome(rally(0, 9, 700, 0), null, 577)).toBe(123);
    expect(rallyOverHome(rally(0, 9, 30, 10), 600, 577)).toBe(53);
    expect(rallyOverHome(rally(0, 9, 30, 10), null, 577)).toBeNull();
  });
});

describe("a plan with a rally point", () => {
  const plan = [h, wp(1, 300, 0, 80), wp(2, 300, 300, 80), rtl];
  const r = rally(200, 420);
  afterEach(() => {
    useGeo.getState().set({ rally: [], rallyDirty: false });
    useApp.setState({ vehicleSeen: false, t: null });
  });
  const flat = async () => 577;

  it("checks the ground on the way to it, at its height", async () => {
    // As flown in ArduCopter SITL: from 80 m up to the rally point's 90 m, and there.
    useGeo.getState().set({ rally: [r] });
    const p = (await computeProfile(plan, 20, flat))!;
    const end = p.jumps!.at(-1)!;
    expect(end.ret).toEqual({ lift: 10 });
    expect(end.vertices[1]).toMatchObject({ seq: 3, lat: r.lat, lon: r.lon, amsl: 667 });
  });
  it("runs the checks again when a rally point is set or moved", () => {
    const none = returnToKey();
    useGeo.getState().set({ rally: [r] });
    const one = returnToKey();
    useGeo.getState().set({ rally: [rally(210, 420)] });
    expect(new Set([none, one, returnToKey()]).size).toBe(3);
  });
  it("checks airspace on the way to it and lands there", () => {
    useGeo.getState().set({ rally: [r] });
    const path = missionPath(plan, 577, () => 577, { ret: returnFlight(), level: true });
    expect(path.slice(-3).map((p) => [p.seq, p.lat, Math.round(p.amsl!), Math.round(p.agl!)])).toEqual([
      [3, plan[2].x, 667, 90],
      [3, r.lat, 667, 90],
      [3, r.lat, 577, 0],
    ]);
    expect(rallyTaken(plan, returnFlight()!.to)).toEqual([r]);
    expect(rallyTaken(plan.slice(0, 3), returnFlight()!.to)).toEqual([]);
  });
  it("times the flight to it", () => {
    useGeo.getState().set({ rally: [r] });
    const model = { ...vehicleSpeeds({}, "ardupilot", "copter").model, cruise: 10 };
    const ret = returnFlight();
    const there = missionStats(plan, model, { returnPlace: returnPlace(ret!.to, ret, plan) })!;
    const back = missionStats(plan, model)!;
    expect(there.returnDistance).toBeCloseTo(156, 0);
    expect(back.returnDistance).toBeCloseTo(424, 0);
    expect(there.maxAlt).toBe(90);
  });
  it("checks the way home as well while the vehicle doesn't have the points", async () => {
    useApp.setState({ vehicleSeen: true, t: { firmware: "ardupilot", class: "copter", vtol: "no" } } as never);
    useGeo.getState().set({ rally: [r], rallyDirty: true });
    const ends = async () => (await computeProfile(plan, 20, flat, { ...returnFlight()!, alt: 15 }))!.jumps!.map((j) => [j.vertices[1].lat, !!j.ret!.unsent]);
    expect(await ends()).toEqual([[r.lat, false], [home.lat, true]]);
    const path = missionPath(plan, 577, () => 577, { ret: returnFlight(), level: true });
    expect(path.at(-1)).toMatchObject({ lat: home.lat, lon: home.lon, agl: 0 });
    expect(path.some((p) => p.lat === r.lat)).toBe(true);
    const unsent = returnToKey();
    useGeo.getState().set({ rallyDirty: false }); // written
    expect(returnToKey()).not.toBe(unsent);
    expect(await ends()).toEqual([[r.lat, false]]);
  });

  const to = (rp: typeof r) => () => rp;
  const last = async (ret: ReturnFlight, z = 80, ground: (lat: number) => number = () => 577) =>
    (await computeProfile([h, wp(1, 300, 0, z), wp(2, 300, 300, z), rtl], 20, async (lat) => ground(lat), ret))!.jumps!.at(-1)!;
  it("ArduPlane flies a straight slope to the point's own height", async () => {
    const j = await last({ alt: 100, slope: true, to: to(rally(200, 420, 40)) });
    expect(j.vertices.map((v) => v.amsl)).toEqual([657, 617]);
    expect(j.ret).toEqual({ lift: 0 });
  });
  it("PX4 comes its return height over the point", async () => {
    const j = await last({ alt: 60, slope: false, over: true, to: to(r) });
    expect(j.vertices.map((v) => v.amsl)).toEqual([727, 727]);
    expect(j.ret).toEqual({ lift: 70 });
  });
  it("takes a point's height above sea level or above its ground", async () => {
    const ret = { alt: 15, slope: false };
    expect((await last({ ...ret, to: to(rally(200, 420, 700, 0)) })).vertices[1].amsl).toBe(700);
    const hill = rally(200, 420, 90, 10);
    expect((await last({ ...ret, to: to(hill) }, 80, (lat) => (lat === hill.lat ? 600 : 577))).vertices[1].amsl).toBe(690);
    const model = { ...vehicleSpeeds({}, "ardupilot", "copter").model, cruise: 10 };
    const max = (items: MissionItem[], rp: typeof r) => missionStats(items, model, { returnPlace: returnPlace(to(rp), ret, items) })!.maxAlt;
    expect(max(plan, rally(200, 420, 700, 0))).toBe(123);
    // A home row at 0 m is one whose height isn't known: no climb to 700 m over home.
    expect(max([{ ...h, z: 0 }, ...plan.slice(1)], rally(200, 420, 700, 0))).toBe(80);
    expect(max(plan, hill)).toBe(80);
  });
});
