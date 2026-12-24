import { beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({ removeLink: vi.fn(), disconnect: vi.fn(), linkInfo: vi.fn() }));
vi.mock("./core", () => ({ core, inTauri: false, isCoreError: () => false, onCoreEvent: vi.fn(), subscribeTelemetry: vi.fn() }));
const safety = vi.hoisted(() => ({ ok: true, armed: [] as boolean[] }));
vi.mock("./safety", async (load) => ({
  ...(await load<typeof import("./safety")>()),
  guarded: async (_a: unknown, armed: boolean, send: () => unknown) => {
    safety.armed.push(armed);
    if (safety.ok) await send();
    return safety.ok;
  },
}));

import { useFleet } from "./fleet";
import { startEntries, useKnownDrones, type KnownDrone } from "./knownDrones";
import { linkName } from "./linkNames";
import { putBack, removeConnection, removeDrone, useRemoved } from "./removeConnection";
import { forgetOpenLinks, noteOpenLinks, saveFleet, useSavedFleets } from "./savedFleets";
import { DEFAULT_SETTINGS, useApp } from "./store";

const id = "a".repeat(64);
const uav = `uavlink:${id}`;
const [usb, slow, tcp] = ["serial:COM5:115200", "serial:COM5:57600", "tcpout:10.0.0.2:5760"];
const drone = (link: string, sysid = 1): KnownDrone => ({ link, sysid, name: "", icon: "quad", class: "copter", model: null, color: "#f97316", seen: 100, battery: 80, aircraft: "", setup: ["compass"] });

/** Everything kept, to compare before and after. */
const kept = () => {
  const { fleets, lastOpen, loadedId } = useSavedFleets.getState();
  return JSON.stringify({ settings: useApp.getState().settings, known: useKnownDrones.getState().list, fleets, lastOpen, loadedId });
};
const cards = () => {
  const s = useApp.getState().settings;
  const { list: known, hidden } = useKnownDrones.getState();
  return startEntries({ known, hidden, lastOpen: useSavedFleets.getState().lastOpen, recent: s.recentLinks, uavcast: s.uavcastDrones.map((d) => `uavlink:${d.id}`), named: (u) => !!linkName(u) }).map((e) => e.link);
};
const toast = () => useApp.getState().toasts.at(-1);
const undo = () => toast()!.action!.run();

beforeEach(() => {
  for (const f of Object.values(core)) f.mockReset().mockResolvedValue(undefined);
  Object.assign(safety, { ok: true, armed: [] });
  useSavedFleets.getState().reset();
  forgetOpenLinks();
  useKnownDrones.getState().reset();
  useFleet.setState({ links: [], vehicles: [] });
  useApp.setState({
    toasts: [],
    connected: false,
    demo: false,
    settings: {
      ...DEFAULT_SETTINGS,
      lastLink: uav,
      recentLinks: [tcp, uav, usb],
      uavcastDrones: [{ id, name: "Osprey" }],
      linkNames: { [usb]: "Bench", [tcp]: "Boat" },
      highLatencyLinks: [usb],
      vehicleMeta: { [`1@${uav}`]: { name: "Quad" }, "1@serial:COM5": { name: "Wing" } },
    },
  });
  useKnownDrones.getState().set({ list: [drone(uav), drone(usb), drone(tcp)] });
  useSavedFleets.getState().set({ lastOpen: [uav, usb] });
  saveFleet("All", [uav, usb, tcp]);
  saveFleet("Only Osprey", [uav]);
});

describe("removing a connection", () => {
  it.each([uav, usb, tcp])("leaves nothing of %s anywhere, and Undo puts all of it back", async (url) => {
    const before = kept();
    await removeConnection(url);
    expect(cards()).not.toContain(url);
    expect(cards()).toHaveLength(2);
    expect(useRemoved.getState().links).toContain(url);
    const after = kept();
    expect(after).not.toContain(url);
    if (url === uav) expect(after).not.toContain(id);
    undo();
    expect(JSON.parse(kept())).toEqual(JSON.parse(before));
    expect(useRemoved.getState().links).not.toContain(url);
  });

  it("takes it out of saved fleets, deletes one left empty and says which", async () => {
    await removeConnection(uav);
    expect(useSavedFleets.getState().fleets.map((f) => [f.name, f.links])).toEqual([["All", [usb, tcp]]]);
    expect(toast()!.text).toContain("Only Osprey");
  });

  it("Undo leaves alone what changed since", async () => {
    await removeConnection(uav);
    const action = toast()!.action!;
    saveFleet("All", [tcp]);
    useApp.getState().setSettings({ lastLink: tcp, recentLinks: [tcp] });
    action.run();
    expect(useSavedFleets.getState().fleets.find((f) => f.name === "All")!.links).toEqual([tcp]);
    expect(useApp.getState().settings.lastLink).toBe(tcp);
    expect(useApp.getState().settings.recentLinks).toEqual([tcp, uav]);
  });

  it.each([
    ["the first one first", [0, 1]],
    ["the last one first", [1, 0]],
  ])("Undo works in any order: %s", async (_, order) => {
    const before = kept();
    await removeConnection(uav);
    await removeConnection(usb);
    const undos = useApp.getState().toasts.map((x) => x.action!.run);
    expect(undos).toHaveLength(2);
    for (const i of order) undos[i]();
    const fleets = (k: string) => JSON.parse(k).fleets;
    expect(fleets(kept())).toEqual(fleets(before));
  });

  it("Undo brings back a fleet emptied by several removals, one link at a time", async () => {
    useSavedFleets.getState().set({ fleets: [] });
    saveFleet("Pair", [usb, tcp]);
    await removeConnection(usb);
    await removeConnection(tcp);
    expect(useSavedFleets.getState().fleets).toEqual([]);
    const [first, second] = useApp.getState().toasts.map((x) => x.action!.run);
    first();
    expect(useSavedFleets.getState().fleets.map((f) => f.links)).toEqual([[usb]]);
    second();
    expect(useSavedFleets.getState().fleets.map((f) => f.links)).toEqual([[usb, tcp]]);
  });

  it("Undo doesn't bring back a fleet the user deleted, or a link they saved it without", async () => {
    await removeConnection(tcp);
    saveFleet("All", [uav, usb]);
    await removeConnection(usb);
    const [first] = useApp.getState().toasts.map((x) => x.action!.run);
    first();
    expect(useSavedFleets.getState().fleets.find((f) => f.name === "All")!.links).toEqual([uav]);
  });

  it("two drones with the same name each get their own Undo", async () => {
    await removeConnection(usb, "Quadcopter");
    await removeConnection(tcp, "Quadcopter");
    useApp.getState().toasts.forEach((x) => x.action!.run());
    expect(useApp.getState().settings.recentLinks).toEqual([tcp, uav, usb]);
  });

  it("a link taken back still reopens on the next start while others are open", async () => {
    await removeConnection(uav);
    undo();
    noteOpenLinks([usb], true, false);
    expect(useSavedFleets.getState().lastOpen).toEqual([usb, uav]);
  });

  it("removing the only open link leaves the others from last time, and Undo knows it was one", async () => {
    useApp.setState({ connected: true, linkUrl: usb });
    useFleet.setState({ links: [usb] });
    await removeConnection(usb);
    expect(core.disconnect).toHaveBeenCalledOnce();
    expect(useSavedFleets.getState().lastOpen).toEqual([uav]);
    undo();
    expect(useSavedFleets.getState().lastOpen).toEqual([uav, usb]);
  });

  it("closes a link the core just opened", async () => {
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, url: usb, links: [usb, tcp], simLinks: [] });
    useApp.setState({ connected: true, linkUrl: usb });
    useFleet.setState({ links: [usb] });
    await removeConnection(tcp);
    expect(core.removeLink).toHaveBeenCalledWith(tcp);
  });

  it("stops a link that is being reopened, or it comes back by itself", async () => {
    core.linkInfo.mockResolvedValue({ connected: false, demo: false, url: null, links: [tcp], simLinks: [] });
    useApp.setState({ connected: true, linkUrl: tcp });
    useFleet.setState({ links: [tcp] });
    await removeConnection(tcp);
    expect(core.disconnect).toHaveBeenCalledOnce();
  });

  it("keeps the names of a port while another connection still uses it", async () => {
    useApp.getState().setSettings({ recentLinks: [usb, slow] });
    await removeConnection(slow);
    expect(useApp.getState().settings.vehicleMeta["1@serial:COM5"]).toEqual({ name: "Wing" });
    await removeConnection(usb);
    expect(useApp.getState().settings.vehicleMeta["1@serial:COM5"]).toBeUndefined();
  });

  it("closes it first when it is open", async () => {
    useApp.setState({ connected: true, linkUrl: usb });
    useFleet.setState({ links: [usb, tcp], vehicles: [{ sysid: 1, link: usb, armed: true }] as never });
    await removeConnection(usb);
    expect(core.removeLink).toHaveBeenCalledWith(usb);
    expect(core.disconnect).not.toHaveBeenCalled();
    expect(safety.armed).toEqual([true]);
    useFleet.setState({ links: [tcp], vehicles: [] });
    await removeConnection(tcp);
    expect(core.disconnect).toHaveBeenCalledOnce();
  });

  it("changes nothing when the user keeps the link, or it can't be closed", async () => {
    useApp.setState({ connected: true, linkUrl: usb });
    useFleet.setState({ links: [usb, tcp] });
    const before = kept();
    safety.ok = false;
    await removeConnection(usb);
    safety.ok = true;
    core.removeLink.mockRejectedValue(new Error("busy"));
    await removeConnection(usb);
    expect(kept()).toBe(before);
  });
});

describe("removing a drone from the Start screen", () => {
  it("removes its connection", async () => {
    await removeDrone(uav, 1, "Osprey");
    expect(cards()).not.toContain(uav);
    expect(useApp.getState().settings.uavcastDrones).toEqual([]);
  });
  it("keeps a connection other drones share", async () => {
    const list = [drone(usb, 1), drone(usb, 2)];
    useKnownDrones.getState().set({ list });
    await removeDrone(usb, 1, "One");
    expect(useKnownDrones.getState().list).toEqual([list[1]]);
    expect(useApp.getState().settings.recentLinks).toContain(usb);
    undo();
    expect(useKnownDrones.getState().list).toEqual(list);
  });
});

describe("putBack", () => {
  it("keeps the order, and never adds a second one", () => {
    const is = (x: string) => x === "b";
    expect(putBack(["a", "c"], ["a", "b", "c"], is)).toEqual(["a", "b", "c"]);
    expect(putBack(["b", "a"], ["a", "b"], is)).toEqual(["b", "a"]);
    expect(putBack([], ["a", "b"], is)).toEqual(["b"]);
    expect(putBack(["x", "y", "c"], ["b", "c"], is)).toEqual(["x", "y", "b", "c"]);
  });
});
