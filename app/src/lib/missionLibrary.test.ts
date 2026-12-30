import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { useGeo } from "./geofence";
import { useApp } from "./store";
import { filedAs, forgetOpened, isAsOpened, markOpened, leaveLibraryMission, useLibrary, defaultSite, groupMissions, missionAt, siteAt, siteChoices, type LibraryMission } from "./missionLibrary";

const item = (over: Partial<MissionItem>): MissionItem => ({ seq: 0, frame: 3, command: 16, current: false, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: 30, ...over }) as MissionItem;
const sites = [
  { id: "a", name: "Hamar quarry", lat: 60.8, lon: 11.1, radiusM: 300 },
  { id: "b", name: "Elverum bridge", lat: 60.88, lon: 11.56, radiusM: 500 },
];
const m = (over: Partial<LibraryMission>): LibraryMission => ({ path: over.name ?? "x", name: "x", site: "", modifiedMs: 0, items: 3, home: null, at: null, lengthM: 0, fence: false, rally: 0, error: null, ...over });

const whole = { fence: true, rally: true };
const clean = { fenceDirty: false, rallyDirty: false };

describe("mission library", () => {
  it("still asks when an unsaved fence or rally points stay beside the opened mission", () => {
    const asks = (geo: { fence: boolean; rally: boolean }, was: { fenceDirty: boolean; rallyDirty: boolean }) => (markOpened(geo, was), !isAsOpened());
    const mission = { fence: false, rally: false };
    expect(asks(mission, clean)).toBe(false);
    expect(asks(mission, { ...clean, fenceDirty: true })).toBe(true);
    expect(asks(mission, { ...clean, rallyDirty: true })).toBe(true);
    // The file's own took their place.
    expect(asks({ ...mission, fence: true }, { ...clean, fenceDirty: true })).toBe(false);
    expect(asks({ ...mission, fence: true }, { fenceDirty: true, rallyDirty: true })).toBe(true);
    expect(asks(whole, { fenceDirty: true, rallyDirty: true })).toBe(false);
  });
  it("asks after an undo back to the opened plan once another one was saved over it", () => {
    markOpened(whole, clean);
    expect(isAsOpened()).toBe(true);
    forgetOpened();
    expect(isAsOpened()).toBe(false);
  });
  it("knows a plan that was only opened from one that was changed, so only the changed one is asked about", () => {
    forgetOpened();
    expect(isAsOpened()).toBe(false);
    const mission = [item({ frame: 0, x: 60.8, y: 11.1 }), item({ x: 60.81, y: 11.1 })];
    useApp.setState({ mission, missionDirty: true });
    markOpened(whole, clean);
    expect(isAsOpened()).toBe(true);
    useApp.setState({ mission: [...mission, item({ x: 60.82, y: 11.1 })] });
    expect(isAsOpened()).toBe(false);
    // Undone: the same plan again.
    useApp.setState({ mission });
    expect(isAsOpened()).toBe(true);
    // The fence is part of the plan too.
    useGeo.setState({ zones: [...useGeo.getState().zones] });
    expect(isAsOpened()).toBe(false);
  });
  it("forgets the opened mission when another plan takes its place, not when the same one is read back", () => {
    const current = { path: "p", name: "n", site: "" };
    const plan = [item({ frame: 0, x: 60.8, y: 11.1 }), item({ x: 60.81, y: 11.1 })];
    useLibrary.getState().set({ current });
    // Read back from the vehicle: its own home, and coordinates rounded in the 9th decimal.
    leaveLibraryMission(plan, [item({ frame: 0, x: 60.9, y: 11.2 }), item({ x: 60.810000001, y: 11.1 })]);
    expect(useLibrary.getState().current).toBe(current);
    leaveLibraryMission(plan, [plan[0], item({ x: 60.82, y: 11.1 })]);
    expect(useLibrary.getState().current).toBeNull();
    useLibrary.getState().set({ current });
    leaveLibraryMission();
    expect(useLibrary.getState().current).toBeNull();
  });

  it("goes by the name and site the library filed a mission under, not by what was typed", () => {
    const path = "Missions/Farm A-B/North-field.plan";
    const lib = { root: "Missions", sites: ["Farm A-B"], missions: [m({ path, name: "North-field", site: "Farm A-B" })] };
    useLibrary.getState().set({ lib, current: { path, name: "North/field", site: "Farm A/B" } });
    expect(filedAs(path)).toEqual({ path, name: "North-field", site: "Farm A-B" });
    // Saved as "farm a-b", which Windows puts in the folder that is there.
    useLibrary.getState().set({ current: { path: path.toLowerCase(), name: "north-field", site: "farm a-b" } });
    expect(filedAs(path.toLowerCase())).toEqual({ path, name: "North-field", site: "Farm A-B" });
    // Another plan took its place while the list was read again.
    useLibrary.getState().set({ current: null });
    expect(filedAs(path)).toBeNull();
    useLibrary.getState().set({ lib: null });
  });

  it("places a mission by its home, else its first item with a position", () => {
    expect(missionAt([item({ frame: 0, x: 60.8, y: 11.1 }), item({ x: 1, y: 1 })])).toEqual({ lat: 60.8, lon: 11.1 });
    // No home: takeoff without a position is skipped, the waypoint counts.
    expect(missionAt([item({ frame: 0 }), item({ command: 22 }), item({ x: 60.88, y: 11.56 })])).toEqual({ lat: 60.88, lon: 11.56 });
    // DO_ commands carry no place.
    expect(missionAt([item({ frame: 0 }), item({ command: 183, x: 5, y: 5 })])).toBeNull();
  });

  it("finds the logbook site a mission is in", () => {
    expect(siteAt({ lat: 60.801, lon: 11.1 }, sites)?.name).toBe("Hamar quarry"); // ~111 m away
    expect(siteAt({ lat: 60.81, lon: 11.1 }, sites)).toBeNull(); // ~1.1 km
    expect(defaultSite([item({ frame: 0, x: 60.8805, y: 11.56 })], sites, null)).toBe("Elverum bridge");
    // A mission opened from the library saves back to its own site.
    expect(defaultSite([item({ frame: 0, x: 60.8805, y: 11.56 })], sites, { path: "p", name: "n", site: "Other" })).toBe("Other");
  });

  it("offers each site once", () => {
    expect(siteChoices(["hamar quarry", "Test field"], sites)).toEqual(["Elverum bridge", "hamar quarry", "Test field"]);
  });

  it("groups by site, newest first, sites without a name last", () => {
    const list = [m({ name: "Old", site: "B", modifiedMs: 1 }), m({ name: "New", site: "B", modifiedMs: 5 }), m({ name: "Loose", modifiedMs: 9 }), m({ name: "A1", site: "A", modifiedMs: 2 })];
    const g = groupMissions(list, "", null);
    expect(g.map((x) => x.site)).toEqual(["A", "B", ""]);
    expect(g[1].missions.map((x) => x.name)).toEqual(["New", "Old"]);
    expect(groupMissions(list, "new", null).map((x) => x.missions.map((y) => y.name))).toEqual([["New"]]);
    expect(groupMissions(list, "b", null)[0].missions).toHaveLength(2); // site name matches too
  });

  it("puts the nearest site and mission first when there is a reference point", () => {
    const list = [m({ name: "Far", site: "Elverum", at: { lat: 60.88, lon: 11.56 } }), m({ name: "Near", site: "Quarry", at: { lat: 60.8, lon: 11.1 } }), m({ name: "Nowhere", site: "Quarry" })];
    const g = groupMissions(list, "", { lat: 60.8, lon: 11.1 });
    expect(g.map((x) => x.site)).toEqual(["Quarry", "Elverum"]);
    expect(g[0].missions.map((x) => x.name)).toEqual(["Near", "Nowhere"]);
    expect(g[0].missions[0].distM).toBeCloseTo(0, 3);
    expect(g[0].missions[1].distM).toBeNull();
  });
});
