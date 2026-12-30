import { beforeEach, describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { CMD, newWaypoint } from "./mission";
import { addWaypointHere, deleteItem, insertNear, insertOnLeg, insertRow, moveItem, removeRows, setItemAlt, setItemCommand, typeChoices, waypointAt, withCommandRow } from "./missionEdit";
import { useApp } from "./store";

const wp = (seq: number, lat: number, lon: number, z = 30): MissionItem => newWaypoint(seq, lat, lon, z);
const jump = (seq: number, target: number): MissionItem => ({ ...newWaypoint(seq, 0, 0, 0, 2), command: CMD.DO_JUMP, param1: target, param2: 1 });

function plan(): MissionItem[] {
  return [wp(0, 60, 10, 0), wp(1, 60.001, 10), wp(2, 60.002, 10), wp(3, 60.003, 10), jump(4, 2)];
}

describe("removeRows", () => {
  it("keeps home and renumbers", () => {
    const out = removeRows(plan(), [0, 1]);
    expect(out.map((x) => x.seq)).toEqual([0, 1, 2, 3]);
    expect(out[0].x).toBe(60);
    expect(out[1].x).toBe(60.002);
  });
  it("moves DO_JUMP targets with their rows", () => {
    expect(removeRows(plan(), [1])[3].param1).toBe(1);
  });
  it("points a jump to a removed row at the row that took its place", () => {
    expect(removeRows(plan(), [2])[3].param1).toBe(2);
  });
});

describe("insertRow", () => {
  it("shifts later DO_JUMP targets", () => {
    const out = insertRow(plan(), 2, wp(0, 1, 1));
    expect(out.map((x) => x.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(out[2].x).toBe(1);
    expect(out[5].param1).toBe(3);
  });
  it("never goes before home", () => {
    expect(insertRow(plan(), 0, wp(0, 1, 1))[1].x).toBe(1);
  });
});

describe("waypointAt", () => {
  it("is halfway between its neighbours", () => {
    const w = waypointAt(plan(), 2, 50, 3);
    expect(w.x).toBeCloseTo(60.0015, 6);
    expect(w.y).toBeCloseTo(10, 6);
  });
});

describe("typeChoices", () => {
  it("offers spline waypoints on ArduPilot only", () => {
    expect(typeChoices("ardupilot")).toContain(82);
    expect(typeChoices("px4")).not.toContain(82);
  });
  it("offers INAV only the commands it has", () => {
    const c = typeChoices("inav");
    expect(c).not.toContain(17);
    expect(c).not.toContain(18);
    expect(c).toContain(CMD.NAV_WAYPOINT);
  });
});

describe("store actions", () => {
  beforeEach(() => useApp.getState().set({ mission: plan(), missionDirty: false, selectedWp: null }));
  const m = () => useApp.getState().mission;

  it("deletes one item", () => {
    deleteItem(3);
    expect(m()).toHaveLength(4);
    expect(useApp.getState().missionDirty).toBe(true);
    deleteItem(0);
    expect(m()).toHaveLength(4);
  });
  it("inserts before and after, selecting the new one", () => {
    insertNear(2, "before");
    expect(m()[2].x).toBeCloseTo(60.0015, 6);
    expect(useApp.getState().selectedWp).toBe(2);
    insertNear(3, "after");
    expect(m()[4].x).toBeCloseTo(60.0025, 6);
  });
  it("adds a waypoint where a leg's dot was dropped, between its ends in height", () => {
    useApp.getState().set({ mission: plan().map((x, i) => (i === 3 ? { ...x, z: 50 } : x)) });
    insertOnLeg(2, 3, 60.0024, 10.001);
    expect(m()[3]).toMatchObject({ seq: 3, x: 60.0024, y: 10.001, z: 40 });
    expect(m()).toHaveLength(6);
    // The jump still points at the row it did.
    expect(m()[5].param1).toBe(2);
    expect(useApp.getState().selectedWp).toBe(3);
  });
  it("moves an item but never above home", () => {
    moveItem(2, -1);
    expect(m()[1].x).toBe(60.002);
    moveItem(1, -1);
    expect(m()[1].x).toBe(60.002);
  });
  it("adds a waypoint here even while the fence list takes the Plan map's clicks", async () => {
    const { useGeo } = await import("./geofence");
    useGeo.getState().set({ layer: "fence" });
    addWaypointHere(61, 11);
    useGeo.getState().set({ layer: "mission" });
    expect(m()).toHaveLength(6);
    expect(m()[5].x).toBe(61);
  });
  it("sets altitude and type, keeping the place", () => {
    setItemAlt(1, 75);
    expect(m()[1].z).toBe(75);
    setItemCommand(1, CMD.NAV_LOITER_TIME);
    expect(m()[1].command).toBe(CMD.NAV_LOITER_TIME);
    expect(m()[1].x).toBe(60.001);
    expect(m()[1].z).toBe(75);
  });
  it("puts a landing on the ground, and a landing turned back into a waypoint at the height before it", () => {
    setItemAlt(1, 75);
    setItemCommand(2, CMD.NAV_LAND);
    expect(m()[2]).toMatchObject({ command: CMD.NAV_LAND, x: 60.002, z: 0, frame: 3 });
    setItemCommand(2, CMD.NAV_WAYPOINT);
    expect(m()[2]).toMatchObject({ command: CMD.NAV_WAYPOINT, x: 60.002, z: 75, frame: 3 });
  });
  it("adds a landing on the ground, not at the height new waypoints get", () => {
    const at = withCommandRow(m(), m().length, CMD.NAV_LAND);
    expect(at[at.length - 1]).toMatchObject({ command: CMD.NAV_LAND, z: 0, frame: 3 });
    const loiter = withCommandRow(m(), m().length, CMD.NAV_LOITER_TIME);
    expect(loiter[loiter.length - 1].z).toBeGreaterThan(0);
  });
});
