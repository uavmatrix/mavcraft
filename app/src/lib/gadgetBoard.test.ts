import { beforeEach, describe, expect, it, vi } from "vitest";

// Opening the map window is the main window's job; here it only records the ask.
const detachMap = vi.fn(async () => {});
vi.mock("./mapWindow", () => ({ detachMap: () => detachMap() }));
// The board window is already open.
const setSize = vi.hoisted(() => vi.fn(async (_: { width: number; height: number }) => {}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({ WebviewWindow: { getByLabel: async () => ({ setFocus: async () => {}, setSize }) } }));

import { MAP_SURFACE, destinations, dockMapGadgets, undockMapGadgets, gadgetBackToFly, gadgetToMap, groupBackToFly, groupToMap, openCockpit, popOutGadget, popOutGroup, surfaceOf } from "./gadgetBoard";
import { addToGroup, createGroup } from "./gadgetGroups";
import { useApp, type GadgetCfg } from "./store";

const gadget = (id: string, x = 10, y = 20, board?: string): GadgetCfg => ({ id, kind: "readout", field: "alt", x, y, w: 100, h: 50, ...(board ? { board } : {}) });
const find = (id: string) => useApp.getState().settings.gadgets.find((g) => g.id === id)!;
const group = (id: string) => (useApp.getState().settings.gadgetGroups ?? []).find((g) => g.id === id)!;

describe("gadgets in the map window", () => {
  beforeEach(() => {
    detachMap.mockClear();
    useApp.getState().setSettings({ gadgets: [gadget("a", 500, 60), gadget("b", 600, 60), gadget("c", 700, 60)], gadgetGroups: [] });
  });

  it("offers every place but the one a gadget is on", () => {
    expect(destinations(undefined)).toEqual(["map", "board"]);
    expect(destinations(MAP_SURFACE)).toEqual(["fly", "board"]);
    expect(destinations("1")).toEqual(["fly", "map"]);
    expect([undefined, MAP_SURFACE, "1"].map(surfaceOf)).toEqual(["fly", "map", "board"]);
  });

  it("moves a gadget to the map window and back, each time where it was", () => {
    gadgetToMap("a");
    expect(find("a")).toMatchObject({ board: MAP_SURFACE, home: { x: 500, y: 60 } });
    expect(detachMap).toHaveBeenCalledTimes(1);
    // Moved around in the map window, then back to the Fly view.
    useApp.getState().setSettings({ gadgets: useApp.getState().settings.gadgets.map((g) => (g.id === "a" ? { ...g, x: 300, y: 200 } : g)) });
    gadgetBackToFly("a");
    const back = find("a");
    expect(back).toMatchObject({ x: 500, y: 60, mapAt: { x: 300, y: 200 } });
    expect(back.board).toBeUndefined();
    expect(back.home).toBeUndefined();
    // Next time it goes to the map window it lands where it was there.
    gadgetToMap("a");
    expect(find("a")).toMatchObject({ board: MAP_SURFACE, x: 300, y: 200 });
  });

  it("takes a gadget out of its Fly view group when it goes to the map window", () => {
    const id = createGroup({ x: 0, y: 0 }, undefined, ["a", "b"]);
    gadgetToMap("a");
    expect(group(id).items).toEqual(["b"]);
  });

  it("moves a whole group with its gadgets, and back", () => {
    const id = createGroup({ x: 400, y: 40 }, undefined, ["a", "b"]);
    groupToMap(id);
    expect(group(id)).toMatchObject({ board: MAP_SURFACE, home: { x: 400, y: 40 }, items: ["a", "b"] });
    expect(find("a").board).toBe(MAP_SURFACE);
    expect(find("b").board).toBe(MAP_SURFACE);
    expect(find("c").board).toBeUndefined();
    groupBackToFly(id);
    expect(group(id)).toMatchObject({ x: 400, y: 40 });
    expect(group(id).board).toBeUndefined();
    expect(find("a").board).toBeUndefined();
  });

  it("shows the map window's gadgets and groups on the Fly view while the map is docked, and sends them back", () => {
    const id = createGroup({ x: 400, y: 40 }, undefined, ["a", "b"]);
    groupToMap(id);
    // Placed in the map window.
    useApp.getState().setSettings({ gadgetGroups: useApp.getState().settings.gadgetGroups!.map((g) => (g.id === id ? { ...g, x: 700, y: 300 } : g)) });
    dockMapGadgets();
    expect(group(id)).toMatchObject({ x: 400, y: 40, items: ["a", "b"], fromMap: true, mapAt: { x: 700, y: 300 } });
    expect(group(id).board).toBeUndefined();
    expect(find("a").board).toBeUndefined();
    expect(find("a").fromMap).toBe(true);
    // Moved on the Fly view while docked, then the map pops out again.
    useApp.getState().setSettings({ gadgetGroups: useApp.getState().settings.gadgetGroups!.map((g) => (g.id === id ? { ...g, x: 450, y: 90 } : g)) });
    undockMapGadgets();
    expect(group(id)).toMatchObject({ board: MAP_SURFACE, x: 700, y: 300, home: { x: 450, y: 90 } });
    expect(group(id).fromMap).toBeUndefined();
    expect(find("a").board).toBe(MAP_SURFACE);
    expect(find("c").board).toBeUndefined();
  });

  it("leaves Fly view gadgets alone when the map pops out, and drops the mark on an explicit move", () => {
    gadgetToMap("a");
    dockMapGadgets();
    expect(find("a")).toMatchObject({ fromMap: true });
    // Moved to the map window by hand while docked: no longer marked.
    gadgetToMap("a");
    expect(find("a").fromMap).toBeUndefined();
    expect(find("a").board).toBe(MAP_SURFACE);
    undockMapGadgets();
    expect(find("b").board).toBeUndefined();
    expect(find("c").board).toBeUndefined();
  });

  it("keeps groups whole when their members changed while the map was docked", () => {
    const mapGroup = createGroup({ x: 400, y: 40 }, undefined, ["a"]);
    groupToMap(mapGroup);
    dockMapGadgets();
    // While docked: c (a Fly gadget) joins the map group; a moves to a Fly group.
    const flyGroup = createGroup({ x: 100, y: 40 }, undefined, ["b"]);
    addToGroup(mapGroup, "c");
    addToGroup(flyGroup, "a");
    undockMapGadgets();
    expect(group(mapGroup).board).toBe(MAP_SURFACE);
    expect(find("c").board).toBe(MAP_SURFACE);
    expect(group(flyGroup).board).toBeUndefined();
    expect(find("a").board).toBeUndefined();
    expect(find("a").fromMap).toBeUndefined();
    expect(find("b").board).toBeUndefined();
  });
});

describe("map window gadgets on the board", () => {
  beforeEach(() => {
    useApp.getState().setSettings({ gadgets: [gadget("m", 30, 40, MAP_SURFACE), gadget("n", 30, 120, MAP_SURFACE), gadget("f", 500, 60)], gadgetGroups: [], cockpits: [{ id: "c1", name: "C", w: 400, h: 300, gadgets: [gadget("k", 12, 44)], groups: [] }], activeCockpit: null });
  });

  it("keeps a gadget made in the map window when a cockpit opens on the board", async () => {
    await popOutGadget("m");
    expect(find("m")).toMatchObject({ board: "1", mapAt: { x: 30, y: 40 } });
    expect(find("m").home).toBeDefined();
    await openCockpit("c1");
    const m = find("m");
    expect(m).toBeDefined();
    expect(m.board).toBeUndefined();
  });

  it("keeps a group made in the map window, with its gadgets, when a cockpit opens", async () => {
    const id = createGroup({ x: 20, y: 20 }, MAP_SURFACE, ["m", "n"]);
    await popOutGroup(id, { w: 220, h: 80 });
    expect(group(id).home).toBeDefined();
    await openCockpit("c1");
    expect(group(id).board).toBeUndefined();
    expect(group(id).items).toEqual(["m", "n"]);
    expect(find("m")).toBeDefined();
    expect(find("n")).toBeDefined();
  });
});

describe("opening another cockpit on the board", () => {
  const onBoard = () => useApp.getState().settings.gadgets.filter((g) => g.board === "1");
  beforeEach(() => {
    setSize.mockClear();
    useApp.getState().setSettings({
      gadgets: [gadget("f", 500, 60)],
      gadgetGroups: [],
      cockpits: [
        { id: "c1", name: "One", w: 400, h: 300, gadgets: [gadget("k", 12, 44)], groups: [] },
        { id: "c2", name: "Two", w: 700, h: 500, gadgets: [gadget("l", 12, 44)], groups: [] },
      ],
      activeCockpit: null,
    });
  });

  it("saves what was changed in the one that was open, as closing the window does", async () => {
    await openCockpit("c1");
    // Moved, and another gadget added.
    const [k] = onBoard();
    useApp.getState().setSettings({ gadgets: [...useApp.getState().settings.gadgets.map((g) => (g.id === k.id ? { ...g, x: 90 } : g)), gadget("new", 200, 44, "1")] });
    await openCockpit("c2");
    const one = useApp.getState().settings.cockpits.find((c) => c.id === "c1")!;
    expect(one.gadgets.map((g) => g.x)).toEqual([90, 200]);
    expect(onBoard()).toHaveLength(1);
    expect(useApp.getState().settings.activeCockpit).toBe("c2");
    expect(find("f")).toMatchObject({ x: 500, y: 60 });
  });

  it("keeps gadgets made on a board that is not a cockpit: they come to the Fly view", async () => {
    useApp.getState().setSettings({ gadgets: [gadget("f", 500, 60), gadget("made", 12, 44, "1")] });
    await openCockpit("c1");
    expect(find("made")).toBeDefined();
    expect(find("made").board).toBeUndefined();
    expect(onBoard()).toHaveLength(1);
  });

  it("gives the open window the cockpit's size", async () => {
    await openCockpit("c2");
    expect(setSize.mock.calls[0][0]).toMatchObject({ width: 700, height: 500 });
  });

  it("leaves the open cockpit as it is when it is picked again", async () => {
    await openCockpit("c1");
    const [k] = onBoard();
    useApp.getState().setSettings({ gadgets: useApp.getState().settings.gadgets.map((g) => (g.id === k.id ? { ...g, x: 90 } : g)) });
    await openCockpit("c1");
    expect(onBoard()).toMatchObject([{ id: k.id, x: 90 }]);
  });

  it("leaves the open cockpit alone when its last gadget was removed", async () => {
    await openCockpit("c1");
    useApp.getState().setSettings({ gadgets: useApp.getState().settings.gadgets.filter((g) => g.board !== "1") });
    setSize.mockClear();
    await openCockpit("c1");
    expect(onBoard()).toEqual([]);
    expect(setSize).not.toHaveBeenCalled();
  });

  it("is never too small for its gadgets, also after more were added", async () => {
    await openCockpit("c1");
    useApp.getState().setSettings({ gadgets: [...useApp.getState().settings.gadgets, gadget("new", 600, 500, "1")] });
    await openCockpit("c2");
    expect(useApp.getState().settings.cockpits.find((c) => c.id === "c1")).toMatchObject({ w: 712, h: 562 });
    setSize.mockClear();
    await openCockpit("c1");
    expect(setSize.mock.calls[0][0]).toMatchObject({ width: 712, height: 562 });
  });

  it("draws a gadget popped out last on top", async () => {
    await openCockpit("c2");
    useApp.getState().setSettings({ gadgets: [gadget("first", 500, 60), ...useApp.getState().settings.gadgets] });
    await popOutGadget("first");
    expect(useApp.getState().settings.gadgets.at(-1)!.id).toBe("first");
  });
});
