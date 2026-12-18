import { beforeEach, describe, expect, it } from "vitest";
import { addToGroup, createGroup, dropIndex, groupOf, membersOf, pruneGroups, removeFromGroup, removeGroupAndGadgets, ungroup, type GadgetGroup } from "./gadgetGroups";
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
  });
});
