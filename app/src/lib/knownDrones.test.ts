import { describe, expect, it } from "vitest";
import { fleetDrones, inOrder, noteDrones, numberedName, ownName, startEntries, withNewId, withoutOrphans, type KnownDrone } from "./knownDrones";

const d = (o: Partial<KnownDrone> = {}): KnownDrone => ({ link: "serial:COM5:115200", sysid: 1, name: "", icon: "quad", class: "copter", model: null, color: "#f97316", seen: 100, battery: 80, aircraft: "", setup: [], ...o });

describe("noteDrones", () => {
  it("keeps what a new look doesn't know yet", () => {
    const { model: _m, setup: _s, ...fresh } = d({ seen: 200, battery: -1 });
    const [got] = noteDrones([d({ setup: ["compass"], aircraft: "a1" })], [fresh]);
    expect(got).toMatchObject({ seen: 200, battery: 80, setup: ["compass"], aircraft: "a1" });
  });
  it("starts afresh when another kind of drone uses the same link and id", () => {
    const { setup: _s, ...fresh } = d({ icon: "plane", battery: -1 });
    expect(noteDrones([d({ setup: ["compass"] })], [fresh])[0]).toMatchObject({ icon: "plane", setup: [], battery: -1 });
  });
  it("keeps two drones on one link apart, last heard first", () => {
    const got = noteDrones([d()], [d({ sysid: 2, seen: 300 })]);
    expect(got.map((x) => x.sysid)).toEqual([2, 1]);
  });
});

describe("withNewId", () => {
  const link = d().link;
  it("keeps one card for a drone that was given another id", () => {
    const list = [d({ setup: ["compass"] }), d({ link: "udpin:0.0.0.0:14550" })];
    const got = withNewId(list, link, 1, 7);
    expect(got).toEqual([{ ...list[0], sysid: 7 }, list[1]]);
    // Heard with its new id before the change was reported done.
    const heard = d({ sysid: 7, seen: 300 });
    expect(withNewId([heard, ...list], link, 1, 7)).toEqual([heard, list[1]]);
  });
  it("leaves drones alone that weren't known with the old id", () => {
    const list = [d({ sysid: 3 })];
    expect(withNewId(list, link, 1, 7)).toBe(list);
  });
});

describe("ownName", () => {
  it("keeps a name given to the drone, also when its link has the same one", () => {
    expect(ownName("DF1", true, "")).toBe("DF1");
    expect(ownName("DF1", true, "DF1")).toBe("DF1");
  });
  it("leaves out its link's name, which can change while it is away", () => {
    expect(ownName("Boat", false, "Boat")).toBe("");
    expect(ownName("Copter 3", false, "")).toBe("");
  });
  it("tells drones that share a named link apart", () => {
    expect(ownName("Copter 3", false, "Boat")).toBe("Copter 3");
  });
});

describe("numberedName", () => {
  const e = (o: Partial<KnownDrone>) => ({ link: d(o).link, drone: d(o) });
  const plain = (x: { drone: KnownDrone | null }) => x.drone?.name || "Quadcopter";
  it("adds the id only to drones that would have the same name", () => {
    const one = e({ sysid: 7 });
    expect(numberedName(one, [one], plain, () => false)).toBe("Quadcopter");
    const two = e({ sysid: 9 });
    expect([one, two].map((x) => numberedName(x, [one, two], plain, () => false))).toEqual(["Quadcopter 7", "Quadcopter 9"]);
  });
  it("leaves a name the user gave alone", () => {
    const all = [e({ sysid: 7, name: "Osprey" }), e({ sysid: 9, name: "Osprey" }), e({ sysid: 11 })];
    expect(all.map((x) => numberedName(x, all, plain, () => false))).toEqual(["Osprey", "Osprey", "Quadcopter"]);
  });
  it("adds the id to a name given to a link only when several drones go by it", () => {
    const osprey = () => "Osprey";
    const all = [e({ sysid: 7 }), e({ sysid: 9, link: "tcpout:10.0.0.2:5760" })];
    expect(all.map((x) => numberedName(x, all, osprey, () => true))).toEqual(["Osprey", "Osprey"]);
    const same = [e({ sysid: 7 }), e({ sysid: 9 })];
    expect(same.map((x) => numberedName(x, same, osprey, () => true))).toEqual(["Osprey 7", "Osprey 9"]);
  });
});

describe("startEntries", () => {
  const o = { known: [] as KnownDrone[], lastOpen: [] as string[], recent: [] as string[], uavcast: [] as string[], hidden: [] as string[], named: () => false };
  it("puts last time's drones first, then the last heard", () => {
    const got = startEntries({ ...o, known: [d(), d({ link: "tcpout:10.0.0.2:5760", seen: 500 })], lastOpen: ["serial:COM5:115200"] });
    expect(got.map((e) => e.link)).toEqual(["serial:COM5:115200", "tcpout:10.0.0.2:5760"]);
  });
  it("leaves out a listening port no drone was heard on", () => {
    expect(startEntries({ ...o, lastOpen: ["udpin:0.0.0.0:14550"] })).toEqual([]);
    expect(startEntries({ ...o, lastOpen: ["udpin:0.0.0.0:14550"], named: () => true })).toHaveLength(1);
    expect(startEntries({ ...o, known: [d({ link: "udpin:0.0.0.0:14550" })], lastOpen: ["udpin:0.0.0.0:14550"] })).toHaveLength(1);
  });
  it("leaves out a link taken off the screen, but not the drones still known on it", () => {
    const link = d().link;
    expect(startEntries({ ...o, lastOpen: [link], recent: [link], hidden: [link] })).toEqual([]);
    expect(startEntries({ ...o, known: [d({ sysid: 2 })], lastOpen: [link], hidden: [link] })).toHaveLength(1);
  });
  it("never offers a replayed log", () => {
    expect(startEntries({ ...o, recent: ["replay:/tmp/a.tlog"] })).toEqual([]);
  });
});

describe("withoutOrphans", () => {
  it("drops a UAVcast drone whose connection was removed, and no other", () => {
    const [gone, kept] = [d({ link: "uavlink:a" }), d({ link: "uavlink:b" })];
    expect(withoutOrphans([gone, d(), kept], ["uavlink:b"])).toEqual([d(), kept]);
  });
});

describe("inOrder", () => {
  it("keeps the cards where they were, with new links last", () => {
    const e = (link: string) => ({ link, drone: null });
    expect(inOrder([e("new"), e("c"), e("a"), e("b")], ["a", "b", "c"]).map((x) => x.link)).toEqual(["a", "b", "c", "new"]);
  });
});

describe("fleetDrones", () => {
  const [a, b] = ["serial:COM5:57600", "tcpout:10.0.0.2:5760"];
  it("counts one drone for each link, in the fleet's order", () => {
    expect(fleetDrones([b, a], [d({ link: a })])).toEqual([
      { link: b, drone: null },
      { link: a, drone: d({ link: a }) },
    ]);
  });
  it("counts every drone heard together on one link", () => {
    const known = [d({ link: a, sysid: 3, seen: 500_000 }), d({ link: a, sysid: 1, seen: 495_000 })];
    expect(fleetDrones([a], known).map((e) => e.drone?.sysid)).toEqual([1, 3]);
  });
  it("leaves out a drone that used the same radio earlier", () => {
    const known = [d({ link: a, sysid: 3, seen: 900_000 }), d({ link: a, sysid: 1, seen: 100_000 })];
    expect(fleetDrones([a], known).map((e) => e.drone?.sysid)).toEqual([3]);
  });
});
