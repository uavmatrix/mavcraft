import { beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  addLink: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  linkInfo: vi.fn(),
}));
vi.mock("./core", () => ({ core, inTauri: false, isCoreError: () => false, onCoreEvent: vi.fn(), subscribeTelemetry: vi.fn() }));
// Opening a fleet asks first only while armed; nothing is armed here.
vi.mock("./safety", () => ({ guardLinkChange: async (f: () => unknown) => (await f(), true) }));

import { useApp } from "./store";
import {
  cleanLinks,
  fleetFromFile,
  fleetToFile,
  forgetOpenLinks,
  noteOpenLinks,
  openFleet,
  restoreOtherLinks,
  saveFleet,
  useSavedFleets,
} from "./savedFleets";

const a = "a".repeat(64);
const b = "b".repeat(64);

beforeEach(() => {
  useSavedFleets.getState().reset();
  useApp.getState().setSettings({ uavcastDrones: [] });
  useApp.getState().set({ connected: false, demo: false });
  for (const f of Object.values(core)) f.mockReset();
});

describe("link lists", () => {
  it("keep real links once, in order, and drop junk", () => {
    expect(
      cleanLinks([`uavlink:${a.toUpperCase()}`, "udpin:0.0.0.0:14550", "udpin:0.0.0.0:14550", "serial:COM5:57600", "tcpout:10.0.0.2:5760", "http://evil", 5, "uavlink:abc", "udp:14551"]),
    ).toEqual([`uavlink:${a}`, "udpin:0.0.0.0:14550", "serial:COM5:57600", "tcpout:10.0.0.2:5760", "udp:14551"]);
    expect(cleanLinks("udpin:0.0.0.0:14550")).toEqual([]);
  });
});

describe("links open last time", () => {
  it("follow the core's list while connected, but not in demo or once disconnected", () => {
    noteOpenLinks(["udpin:0.0.0.0:14550", `uavlink:${a}`], true, false);
    expect(useSavedFleets.getState().lastOpen).toEqual(["udpin:0.0.0.0:14550", `uavlink:${a}`]);
    noteOpenLinks(["udpin:0.0.0.0:14550"], true, true);
    noteOpenLinks([], false, false);
    expect(useSavedFleets.getState().lastOpen).toHaveLength(2);
    forgetOpenLinks();
    expect(useSavedFleets.getState().lastOpen).toEqual([]);
  });

  it("come back on start next to the main link, and failed ones are kept for next time", async () => {
    useApp.getState().set({ connected: true });
    const want = ["udpin:0.0.0.0:14550", `uavlink:${a}`, `uavlink:${b}`];
    core.addLink.mockImplementation(async (u: string) => {
      if (u.includes(b)) throw new Error("unreachable");
    });
    core.linkInfo.mockResolvedValue({ links: ["udpin:0.0.0.0:14550", `uavlink:${a}`] });
    await restoreOtherLinks("udpin:0.0.0.0:14550", want);
    expect(core.addLink.mock.calls.map((c) => c[0])).toEqual([`uavlink:${a}`, `uavlink:${b}`]);
    expect(useSavedFleets.getState().lastOpen).toEqual(want);
  });

  it("ignores the half-open list while restoring", async () => {
    useApp.getState().set({ connected: true });
    useSavedFleets.getState().set({ lastOpen: ["udp:14550", "udp:14551"] });
    core.addLink.mockImplementation(async () => noteOpenLinks(["udp:14550"], true, false));
    core.linkInfo.mockResolvedValue({ links: ["udp:14550", "udp:14551"] });
    await restoreOtherLinks("udp:14550", ["udp:14550", "udp:14551"]);
    expect(useSavedFleets.getState().lastOpen).toEqual(["udp:14550", "udp:14551"]);
  });
});

describe("saved fleets", () => {
  it("save under a name, replacing one with the same name, with the drones' names", () => {
    useApp.getState().setSettings({ uavcastDrones: [{ id: a, name: "Survey quad" }] });
    saveFleet("Mission", ["udp:14550"]);
    const f = saveFleet("mission", [`uavlink:${a}`, "udp:14550"]);
    const { fleets } = useSavedFleets.getState();
    expect(fleets).toHaveLength(1);
    expect(f?.links).toEqual([`uavlink:${a}`, "udp:14550"]);
    expect(f?.drones).toEqual([{ id: a, name: "Survey quad" }]);
    expect(saveFleet("Empty", [])).toBeNull();
  });

  it("open every link: the first as main, the rest added next to it", async () => {
    const f = saveFleet("Mission", ["udp:14550", `uavlink:${a}`, `uavlink:${b}`])!;
    core.connect.mockResolvedValue(undefined);
    core.addLink.mockResolvedValue(undefined);
    core.linkInfo.mockResolvedValue({ links: f.links });
    await openFleet(f);
    expect(core.connect).toHaveBeenCalledWith("udp:14550");
    expect(core.addLink.mock.calls.map((c) => c[0])).toEqual([`uavlink:${a}`, `uavlink:${b}`]);
    expect(useApp.getState().connected).toBe(true);
    expect(useSavedFleets.getState().lastOpen).toEqual(f.links);
  });

  it("when the first link fails, the next one becomes the main link", async () => {
    const f = saveFleet("Mission", ["serial:COM9:57600", "udp:14550", "udp:14551"])!;
    core.connect.mockImplementation(async (u: string) => {
      if (u.startsWith("serial")) throw new Error("no such port");
    });
    core.addLink.mockResolvedValue(undefined);
    core.linkInfo.mockResolvedValue({ links: ["udp:14550", "udp:14551"] });
    await openFleet(f);
    expect(core.connect.mock.calls.map((c) => c[0])).toEqual(["serial:COM9:57600", "udp:14550"]);
    expect(core.addLink).toHaveBeenCalledWith("udp:14551");
  });
});

describe("fleet files", () => {
  it("round-trip, without anything but links and drone names", () => {
    const file = fleetToFile({ name: "Mission", links: [`uavlink:${a}`, "udp:14550"], drones: [{ id: a, name: "Quad" }] });
    expect(Object.keys(file).sort()).toEqual(["drones", "format", "links", "name", "version"]);
    expect(fleetFromFile(JSON.stringify(file))).toEqual({ name: "Mission", links: [`uavlink:${a}`, "udp:14550"], drones: [{ id: a, name: "Quad" }] });
  });

  it("refuse files that aren't fleet files, and drop junk inside one", () => {
    expect(() => fleetFromFile("not json")).toThrow();
    expect(() => fleetFromFile(JSON.stringify({ links: ["udp:14550"] }))).toThrow();
    expect(() => fleetFromFile(JSON.stringify({ format: "mavcraft-fleet", version: 2, links: ["udp:14550"] }))).toThrow();
    expect(() => fleetFromFile(JSON.stringify({ format: "mavcraft-fleet", version: 1, links: ["http://x"] }))).toThrow();
    const f = fleetFromFile(
      JSON.stringify({ format: "mavcraft-fleet", version: 1, name: "", links: [`uavlink:${a}`, "rm -rf"], drones: [{ id: a, name: "Quad" }, { id: b, name: "Not in links" }, { id: "x" }] }),
    );
    expect(f.links).toEqual([`uavlink:${a}`]);
    expect(f.drones).toEqual([{ id: a, name: "Quad" }]);
    expect(f.name).toMatch(/\d$/);
  });
});
