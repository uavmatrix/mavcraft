import { beforeEach, describe, expect, it } from "vitest";
import { addToGroup, createGroup, dropIndex, freeLayout, normSpots, placeInGroup, snapSpot, groupOf, leaveGroups, loadGroups, membersOf, pruneGroups, removeFromGroup, removeGroupAndGadgets, ungroup, type GadgetGroup } from "./gadgetGroups";
import { useApp, type GadgetCfg } from "./store";

const gadget = (id: string, board?: string): GadgetCfg => ({ id, kind: "readout", field: "alt", x: 10, y: 10, w: 100, h: 50, ...(board ? { board } : {}) });
const groups = () => useApp.getState().settings.gadgetGroups;
const rect = (left: number, top: number, w = 100, h = 50) => ({ left, top, width: w, height: h, right: left + w, bottom: top + h }) as DOMRect;

describe("gadget groups", () => {
  beforeEach(() => {
    useApp.getState().setSettings({ gadgets: ["a", "b", "c", "d"].map((id) => gadget(id)), gadgetGroups: [] });
  });

  it("makes a group and moves a gadget between groups", () => {
    const one = createGroup({ x: 5.4, y: 6.6 }, undefined, ["a", "b"]);
    const two = createGroup({ x: 0, y: 0 }, undefined, ["b"]);
    // b left the first group when the second took it.
    expect(groups().find((g) => g.id === one)).toMatchObject({ x: 5, y: 7, items: ["a"] });
    expect(groupOf("b")?.id).toBe(two);
    addToGroup(one, "c");
    addToGroup(one, "b", 0);
    expect(groups().find((g) => g.id === one)?.items).toEqual(["b", "a", "c"]);
    expect(groups().find((g) => g.id === two)?.items).toEqual([]);
  });

  it("takes a gadget out and leaves it where it was dropped", () => {
    const id = createGroup({ x: 0, y: 0 }, undefined, ["a", "b"]);
    removeFromGroup("a", { x: 200.2, y: 80.7 });
    expect(groups().find((g) => g.id === id)?.items).toEqual(["b"]);
    expect(useApp.getState().settings.gadgets.find((g) => g.id === "a")).toMatchObject({ x: 200, y: 81 });
  });

  it("ungroups in place, or removes the group with its gadgets", () => {
    const one = createGroup({ x: 0, y: 0 }, undefined, ["a", "b"]);
    ungroup(one, { a: { x: 300, y: 40 }, b: { x: 410, y: 40 } });
    expect(groups()).toEqual([]);
    expect(useApp.getState().settings.gadgets.map((g) => [g.id, g.x])).toEqual([["a", 300], ["b", 410], ["c", 10], ["d", 10]]);
    createGroup({ x: 0, y: 0 }, undefined, ["c", "d"]);
    removeGroupAndGadgets(groups()[0].id);
    expect(groups()).toEqual([]);
    expect(useApp.getState().settings.gadgets.map((g) => g.id)).toEqual(["a", "b"]);
  });

  it("shows only gadgets that are still here, on the group's own surface", () => {
    const gr: GadgetGroup = { id: "g", x: 0, y: 0, items: ["a", "gone", "x", "b"] };
    const list = [gadget("a"), gadget("b"), gadget("x", "board")];
    expect(membersOf(gr, list).map((g) => g.id)).toEqual(["a", "b"]);
    const pruned = pruneGroups(list, [gr]);
    expect(pruned[0].items).toEqual(["a", "x", "b"]);
    // Nothing to drop: the same list back, so nothing is saved.
    expect(pruneGroups(list, pruned)).toBe(pruned);
  });

  it("finds where a dropped gadget goes in a row, column or grid", () => {
    const row = [
      { id: "a", r: rect(0, 0) },
      { id: "b", r: rect(110, 0) },
      { id: "c", r: rect(220, 0) },
    ];
    expect(dropIndex("row", row, 20, 10)).toBe(0);
    expect(dropIndex("row", row, 170, 10)).toBe(2);
    expect(dropIndex("row", row, 400, 10)).toBe(3);
    // Its own spot does not count.
    expect(dropIndex("row", row, 170, 10, "a")).toBe(1);
    const col = [
      { id: "a", r: rect(0, 0) },
      { id: "b", r: rect(0, 60) },
    ];
    expect(dropIndex("column", col, 50, 70)).toBe(1);
    expect(dropIndex("column", col, 50, 100)).toBe(2);
    const grid = [
      { id: "a", r: rect(0, 0) },
      { id: "b", r: rect(110, 0) },
      { id: "c", r: rect(0, 60) },
      { id: "d", r: rect(110, 60) },
    ];
    expect(dropIndex("grid", grid, 150, 20)).toBe(1);
    expect(dropIndex("grid", grid, 20, 80)).toBe(2);
    expect(dropIndex("grid", grid, 190, 80)).toBe(4);
    // Cells of one row with different heights, bottom-aligned: the row is what counts, not each top.
    const uneven = [
      { id: "a", r: rect(0, 50, 100, 50) },
      { id: "b", r: rect(110, 0, 100, 100) },
      { id: "c", r: rect(0, 110) },
    ];
    expect(dropIndex("grid", uneven, 190, 25)).toBe(2);
    expect(dropIndex("grid", uneven, 20, 25)).toBe(0);
    expect(dropIndex("grid", uneven, 20, 130)).toBe(2);
    expect(dropIndex("grid", uneven, 20, 300)).toBe(3);
  });

  it("removes only the group's gadgets on its own surface", () => {
    useApp.getState().setSettings({ gadgets: [gadget("a"), gadget("b", "board")], gadgetGroups: [{ id: "g", x: 0, y: 0, items: ["a", "b"] }] });
    removeGroupAndGadgets("g");
    expect(useApp.getState().settings.gadgets.map((g) => g.id)).toEqual(["b"]);
    expect(leaveGroups(["a"], [{ id: "g", x: 0, y: 0, items: ["a", "b"] }])[0].items).toEqual(["b"]);
  });

  it("loads groups from a cockpit or file with the gadgets' new ids", () => {
    const ids = new Map([
      ["a", "A1"],
      ["b", "B1"],
    ]);
    const out = loadGroups(
      [
        { id: "old", x: 12, y: -5, items: ["a", "gone", "b", 7], title: "  Power ", titleStyle: "band", layout: "grid", cols: 9, gap: "x", align: "center", seamless: true, frame: "yes" },
        { nope: true },
        "bad",
      ],
      ids,
      "board",
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ x: 12, y: 0, items: ["A1", "B1"], title: "Power", titleStyle: "band", layout: "grid", cols: 6, align: "center", seamless: true, board: "board" });
    expect(out[0].id).not.toBe("old");
    expect(out[0].gap).toBeUndefined();
    expect(out[0].frame).toBeUndefined();
    expect(loadGroups(undefined, ids, undefined)).toEqual([]);
  });
});

describe("free layout", () => {
  it("places gadgets without a spot below the others, and measures the room", () => {
    const m = [
      { id: "a", w: 100, h: 50 },
      { id: "b", w: 80, h: 40 },
      { id: "c", w: 60, h: 30 },
    ];
    const f = freeLayout(m, { a: { x: 20, y: 0 } }, 6);
    expect(f.at.a).toEqual({ x: 20, y: 0 });
    expect(f.at.b).toEqual({ x: 0, y: 56 });
    expect(f.at.c).toEqual({ x: 0, y: 102 });
    expect(f.w).toBe(120);
    expect(f.h).toBe(132);
  });
  it("moves spots so the top-left one is at the corner", () => {
    expect(normSpots({ a: { x: -10, y: 5 }, b: { x: 30, y: 20 } })).toEqual({ spots: { a: { x: 0, y: 0 }, b: { x: 40, y: 15 } }, dx: -10, dy: 5 });
    const same = { a: { x: 0, y: 0 } };
    expect(normSpots(same).spots).toBe(same);
  });
  it("snaps to the other gadgets' edges when near", () => {
    const others = [{ x: 0, y: 0, w: 100, h: 50 }];
    // Left edge to the other's right edge, top to its bottom.
    expect(snapSpot({ x: 103, y: 54 }, { w: 40, h: 40 }, others)).toEqual({ x: 100, y: 50 });
    // Right edge to its right edge.
    expect(snapSpot({ x: 62, y: 80 }, { w: 40, h: 40 }, others)).toEqual({ x: 60, y: 80 });
    // Far away: no snap.
    expect(snapSpot({ x: 200, y: 200 }, { w: 40, h: 40 }, others)).toEqual({ x: 200, y: 200 });
  });
});

describe("placing in a free group", () => {
  beforeEach(() => {
    useApp.getState().setSettings({ gadgets: ["a", "b", "c"].map((id) => gadget(id)), gadgetGroups: [] });
  });
  it("keeps the others still and moves the group when a gadget goes past its left edge", () => {
    const id = createGroup({ x: 100, y: 100 }, undefined, ["a", "b"], { layout: "free" });
    placeInGroup(id, "b", { x: -30, y: 60 }, { a: { x: 0, y: 0 }, b: { x: 0, y: 56 } });
    const gr = groups().find((g) => g.id === id)!;
    expect(gr.spots).toEqual({ a: { x: 30, y: 0 }, b: { x: 0, y: 60 } });
    expect(gr).toMatchObject({ x: 70, y: 100 });
  });
  it("joins a gadget from outside at its spot, and forgets the spot when it leaves", () => {
    const id = createGroup({ x: 0, y: 0 }, undefined, ["a"], { layout: "free", spots: { a: { x: 0, y: 0 } } });
    placeInGroup(id, "c", { x: 120, y: 10 });
    expect(groups()[0]).toMatchObject({ items: ["a", "c"], spots: { a: { x: 0, y: 0 }, c: { x: 120, y: 10 } } });
    removeFromGroup("c");
    expect(groups()[0].spots).toEqual({ a: { x: 0, y: 0 } });
  });
});

describe("free layout overlaps", () => {
  it("pushes a gadget below one it would overlap", () => {
    const f = freeLayout(
      [
        { id: "a", w: 200, h: 120 },
        { id: "b", w: 100, h: 100 },
        { id: "c", w: 50, h: 50 },
      ],
      { a: { x: 0, y: 0 }, b: { x: 20, y: 80 }, c: { x: 300, y: 10 } },
      6,
    );
    expect(f.at.b).toEqual({ x: 20, y: 126 });
    expect(f.at.c).toEqual({ x: 300, y: 10 });
  });
});

describe("placing keeps neighbours where they are drawn", () => {
  it("uses drawn spots over saved ones", () => {
    useApp.getState().setSettings({ gadgets: ["a", "b"].map((id) => gadget(id)), gadgetGroups: [] });
    const id = createGroup({ x: 0, y: 0 }, undefined, ["a", "b"], { layout: "free", spots: { a: { x: 0, y: 0 }, b: { x: 0, y: 80 } } });
    // b is drawn pushed down to 126; moving a sideways must not send b back to 80.
    placeInGroup(id, "a", { x: 40, y: 0 }, { a: { x: 0, y: 0 }, b: { x: 0, y: 126 } });
    expect(groups()[0].spots).toEqual({ a: { x: 40, y: 0 }, b: { x: 0, y: 126 } });
  });
});
