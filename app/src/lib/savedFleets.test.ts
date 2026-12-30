import { beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  addLink: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  fleetFileOpen: vi.fn(),
  fleetFileSaveAs: vi.fn(),
  fleetFileWrite: vi.fn(),
  linkInfo: vi.fn(),
  removeLink: vi.fn(),
}));
vi.mock("./core", () => ({ core, inTauri: false, isCoreError: () => false, onCoreEvent: vi.fn(), subscribeTelemetry: vi.fn() }));
// Nothing is armed unless a test says so, so leaving links asks nothing.

import * as safety from "./safety";
import { useApp } from "./store";
import { useFleet } from "./fleet";
import { forgetDrone } from "./uavlink";
import { linkName } from "./linkNames";
import { simLinks } from "./simLinks";
import {
  cleanLinks,
  deleteFleet,
  dropOpenLink,
  exportFleet,
  fleetChanges,
  fleetFromFile,
  fleetLinkName,
  importFleet,
  writeFleetFile,
  fleetToFile,
  forgetOpenLinks,
  holdOpenLinks,
  dropLinksForReplay,
  keepLinksForReplay,
  reopenAfterReplay,
  noteOpenLinks,
  openFleet,
  openTogether,
  restoreOtherLinks,
  saveFleet,
  undropOpenLink,
  uniqueFleetName,
  useReopen,
  useSavedFleets,
} from "./savedFleets";

const a = "a".repeat(64);
const b = "b".repeat(64);

beforeEach(() => {
  useSavedFleets.getState().reset();
  useApp.getState().setSettings({ uavcastDrones: [] });
  useApp.getState().set({ connected: false, demo: false });
  forgetOpenLinks();
  for (const f of Object.values(core)) f.mockReset();
});

describe("last time's links reopened on start", () => {
  it("are counted as links: one of them may just be listening, with no drone on it", async () => {
    const [idle, drone] = ["udpin:0.0.0.0:14550", "tcpout:10.0.0.1:1"];
    const toast = vi.spyOn(useApp.getState(), "toast");
    useApp.getState().set({ connected: true });
    core.linkInfo.mockResolvedValue({ connected: true, url: idle, links: [idle, drone], demo: false, simLinks: [] });
    core.addLink.mockResolvedValue(undefined);
    await restoreOtherLinks(idle, [idle, drone]);
    expect(toast).toHaveBeenCalledWith("ok", "Reopened 1 more link from last time");
    toast.mockRestore();
  });

  it("are listed in Connections when they don't open, until they do", async () => {
    const [drone, off] = ["tcpout:10.0.0.1:1", "tcpout:10.0.0.44:1"];
    useApp.getState().set({ connected: true });
    core.linkInfo.mockResolvedValue({ connected: true, url: drone, links: [drone], demo: false, simLinks: [] });
    core.addLink.mockRejectedValue("refused");
    holdOpenLinks(true);
    await restoreOtherLinks(drone, [drone, off]);
    expect(useReopen.getState()).toEqual({ restoring: false, pending: [off] });
    // Removed there, and taken back.
    dropOpenLink(off);
    expect(useReopen.getState().pending).toEqual([]);
    undropOpenLink(off, true);
    expect(useReopen.getState().pending).toEqual([off]);
    noteOpenLinks([drone, off], true, false);
    expect(useReopen.getState().pending).toEqual([]);
  });
});

describe("a link removed while last time's links are reopening", () => {
  it("is not opened after all, nor kept for next start", async () => {
    useApp.getState().set({ connected: true });
    useSavedFleets.getState().set({ lastOpen: ["tcpout:10.0.0.1:1", "tcpout:10.0.0.2:1", "tcpout:10.0.0.3:1"] });
    core.linkInfo.mockResolvedValue({ connected: true, url: "tcpout:10.0.0.1:1", links: ["tcpout:10.0.0.1:1", "tcpout:10.0.0.2:1"], demo: false, simLinks: [] });
    core.addLink.mockImplementation(async () => dropOpenLink("tcpout:10.0.0.3:1"));
    holdOpenLinks(true);
    await restoreOtherLinks("tcpout:10.0.0.1:1", ["tcpout:10.0.0.1:1", "tcpout:10.0.0.2:1", "tcpout:10.0.0.3:1"]);
    expect(core.addLink.mock.calls).toEqual([["tcpout:10.0.0.2:1"]]);
    expect(useSavedFleets.getState().lastOpen).toEqual(["tcpout:10.0.0.1:1", "tcpout:10.0.0.2:1"]);
  });

  it("is closed again when it was just opening", async () => {
    const [one, two] = ["tcpout:10.0.0.1:1", "tcpout:10.0.0.2:1"];
    useApp.getState().set({ connected: true });
    useSavedFleets.getState().set({ lastOpen: [one, two] });
    core.linkInfo.mockResolvedValue({ connected: true, url: one, links: [one], demo: false, simLinks: [] });
    core.addLink.mockImplementation(async () => dropOpenLink(two));
    core.removeLink.mockResolvedValue(undefined);
    holdOpenLinks(true);
    await restoreOtherLinks(one, [one, two]);
    expect(core.removeLink.mock.calls).toEqual([[two]]);
    expect(useSavedFleets.getState().lastOpen).toEqual([one]);
  });

  it("is closed again when it was just opening as the first of a fleet, and not remembered", async () => {
    const [one, two] = ["tcpout:10.0.0.1:1", "tcpout:10.0.0.2:1"];
    useApp.getState().setSettings({ recentLinks: [], lastLink: "" });
    core.connect.mockImplementationOnce(async () => dropOpenLink(one)).mockResolvedValue(undefined);
    core.disconnect.mockResolvedValue(undefined);
    core.linkInfo.mockResolvedValue({ connected: true, url: two, links: [two], demo: false, simLinks: [] });
    await openTogether([one, two]);
    expect(core.disconnect).toHaveBeenCalledOnce();
    expect(core.connect.mock.calls.map((c) => c[0])).toEqual([one, two]);
    expect(useApp.getState().settings.recentLinks).toEqual([two]);
    expect(useSavedFleets.getState().lastOpen).toEqual([two]);
  });
});

describe("link lists", () => {
  it("keep real links once, in order, and drop junk", () => {
    expect(
      cleanLinks([`uavlink:${a.toUpperCase()}`, "udpin:0.0.0.0:14550", "udpin:0.0.0.0:14550", "serial:COM5:57600", "tcpout:10.0.0.2:5760", "http://evil", 5, "uavlink:abc", "udp:14551"]),
    ).toEqual([`uavlink:${a}`, "udpin:0.0.0.0:14550", "serial:COM5:57600", "tcpout:10.0.0.2:5760", "udp:14551"]);
    expect(cleanLinks("udpin:0.0.0.0:14550")).toEqual([]);
  });

  it("keep INAV and Betaflight (MSP) links, so they come back on start and in fleets", () => {
    expect(cleanLinks(["msp:serial:COM5:115200", "msp:tcp:127.0.0.1:5761", "msp:http://x", "msp:serial:COM5"])).toEqual([
      "msp:serial:COM5:115200",
      "msp:tcp:127.0.0.1:5761",
    ]);
    useApp.getState().set({ connected: true });
    noteOpenLinks(["udpin:0.0.0.0:14550", "msp:serial:/dev/ttyACM0:115200"], true, false);
    expect(useSavedFleets.getState().lastOpen).toEqual(["udpin:0.0.0.0:14550", "msp:serial:/dev/ttyACM0:115200"]);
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

  it("leave out the core's own simulators, even before it reports demo", () => {
    // The demo's links open a moment before the core says demo is on.
    const demo = ["udpin:127.0.0.1:14600", "udpin:127.0.0.1:14601"];
    noteOpenLinks(demo, true, false, demo);
    expect(useSavedFleets.getState().lastOpen).toEqual([]);
    noteOpenLinks(["udpin:0.0.0.0:14550", ...demo], true, false, demo);
    expect(useSavedFleets.getState().lastOpen).toEqual(["udpin:0.0.0.0:14550"]);
  });

  it("opened together with every drone off are still on the list for the next start", async () => {
    const want = ["udp:14550", `uavlink:${a}`];
    core.connect.mockRejectedValue(new Error("unreachable"));
    core.addLink.mockRejectedValue(new Error("unreachable"));
    core.linkInfo.mockResolvedValue({ connected: false, demo: false, links: [] });
    await openTogether(want);
    expect(useSavedFleets.getState().lastOpen).toEqual(want);
  });

  it("come back on start next to the main link, and failed ones are kept for next time", async () => {
    useApp.getState().set({ connected: true });
    const want = ["udpin:0.0.0.0:14550", `uavlink:${a}`, `uavlink:${b}`];
    core.addLink.mockImplementation(async (u: string) => {
      if (u.includes(b)) throw new Error("unreachable");
    });
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, links: ["udpin:0.0.0.0:14550", `uavlink:${a}`] });
    holdOpenLinks(true);
    await restoreOtherLinks("udpin:0.0.0.0:14550", want);
    expect(core.addLink.mock.calls.map((c) => c[0])).toEqual([`uavlink:${a}`, `uavlink:${b}`]);
    expect(useSavedFleets.getState().lastOpen).toEqual(want);
    // Opening Connections refreshes the list: the drone that was off stays for next start.
    noteOpenLinks(["udpin:0.0.0.0:14550", `uavlink:${a}`], true, false);
    expect(useSavedFleets.getState().lastOpen).toEqual(want);
    // ...until the user disconnects.
    forgetOpenLinks();
    noteOpenLinks(["udp:14550"], true, false);
    expect(useSavedFleets.getState().lastOpen).toEqual(["udp:14550"]);
  });

  it("stop when the user disconnects in the middle", async () => {
    useApp.getState().set({ connected: true });
    core.addLink.mockImplementationOnce(async () => forgetOpenLinks());
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, links: ["udp:14550"] });
    holdOpenLinks(true);
    await restoreOtherLinks("udp:14550", ["udp:14550", "udp:14551", "udp:14552"]);
    expect(core.addLink).toHaveBeenCalledTimes(1);
    expect(useSavedFleets.getState().lastOpen).toEqual([]);
  });

  it("forget a drone the user forgot", () => {
    noteOpenLinks(["udp:14550", `uavlink:${a}`], true, false);
    forgetDrone(a);
    expect(useSavedFleets.getState().lastOpen).toEqual(["udp:14550"]);
  });

  it("ignores the half-open list while restoring", async () => {
    useApp.getState().set({ connected: true });
    useSavedFleets.getState().set({ lastOpen: ["udp:14550", "udp:14551"] });
    core.addLink.mockImplementation(async () => noteOpenLinks(["udp:14550"], true, false));
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, links: ["udp:14550", "udp:14551"] });
    holdOpenLinks(true);
    await restoreOtherLinks("udp:14550", ["udp:14550", "udp:14551"]);
    expect(useSavedFleets.getState().lastOpen).toEqual(["udp:14550", "udp:14551"]);
  });
});

describe("log replay", () => {
  const live = ["udpin:0.0.0.0:14550", `uavlink:${a}`, `uavlink:${b}`];
  const replay = "replay:C:\\Users\\me\\Documents\\Flight Logs\\Saved\\flight.tlog";

  it("never overwrites the links from last time while a log plays", () => {
    noteOpenLinks(live, true, false);
    noteOpenLinks([replay], true, false);
    expect(useSavedFleets.getState().lastOpen).toEqual(live);
  });

  it("brings every live link back when the replay closes", async () => {
    noteOpenLinks(live, true, false);
    useApp.getState().set({ connected: true });
    core.linkInfo.mockResolvedValueOnce({ connected: true, demo: false, links: live, url: live[0] });
    await keepLinksForReplay();
    expect(useSavedFleets.getState().beforeReplay).toEqual(live);
    // The replay plays, then closes: nothing is connected.
    noteOpenLinks([replay], true, false);
    core.linkInfo.mockResolvedValueOnce({ connected: false, demo: false, links: [], url: null });
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, links: live, url: live[0] });
    core.connect.mockResolvedValue(undefined);
    core.addLink.mockResolvedValue(undefined);
    await reopenAfterReplay(0);
    expect(core.connect).toHaveBeenCalledWith(live[0], true);
    expect(core.addLink.mock.calls).toEqual([[live[1], true], [live[2], true]]);
    expect(useApp.getState().connected).toBe(true);
    expect(useSavedFleets.getState().lastOpen).toEqual(live);
    expect(useSavedFleets.getState().beforeReplay).toEqual([]);
  });

  it("brings a simulator's link back pinned to its own simulator", async () => {
    const sim = "tcpout:127.0.0.1:5760";
    simLinks.set(sim, 7);
    try {
      useApp.getState().set({ connected: true });
      core.linkInfo.mockResolvedValueOnce({ connected: true, demo: false, links: [sim, live[0]], url: sim });
      await keepLinksForReplay();
      noteOpenLinks([replay], true, false);
      core.linkInfo.mockResolvedValueOnce({ connected: false, demo: false, links: [], url: null });
      core.linkInfo.mockResolvedValue({ connected: true, demo: false, links: [sim, live[0]], url: sim });
      core.connect.mockResolvedValue(undefined);
      core.addLink.mockResolvedValue(undefined);
      await reopenAfterReplay(0);
      // Never as a link for "the first vehicle heard": only simulator 7 may join there.
      expect(core.connect).toHaveBeenCalledWith(sim, false, 7);
      expect(core.addLink).toHaveBeenCalledWith(live[0], true);
    } finally {
      simLinks.delete(sim);
    }
  });

  it("keeps a drone that doesn't answer for next start", async () => {
    useSavedFleets.getState().set({ beforeReplay: live });
    core.linkInfo.mockResolvedValueOnce({ connected: false, demo: false, links: [], url: null });
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, links: live.slice(0, 2), url: live[0] });
    core.connect.mockResolvedValue(undefined);
    core.addLink.mockImplementation(async (u: string) => {
      if (u.includes(b)) throw new Error("unreachable");
    });
    await reopenAfterReplay(0);
    expect(useSavedFleets.getState().lastOpen).toEqual(live);
  });

  it("keeps the links while switching to another log, and drops them when the user picks a new link", async () => {
    useSavedFleets.getState().set({ beforeReplay: live });
    // Another log took over.
    core.linkInfo.mockResolvedValueOnce({ connected: true, demo: false, links: [replay], url: replay });
    await reopenAfterReplay(0);
    expect(core.connect).not.toHaveBeenCalled();
    expect(useSavedFleets.getState().beforeReplay).toEqual(live);
    // The user connected to something else from Connections.
    forgetOpenLinks();
    core.linkInfo.mockResolvedValueOnce({ connected: true, demo: false, links: ["udp:14560"], url: "udp:14560" });
    await reopenAfterReplay(0);
    expect(core.connect).not.toHaveBeenCalled();
    expect(useSavedFleets.getState().beforeReplay).toEqual([]);
  });

  it("forgets a drone the user forgot during the replay", () => {
    useSavedFleets.getState().set({ beforeReplay: live });
    forgetDrone(a);
    expect(useSavedFleets.getState().beforeReplay).toEqual([live[0], live[2]]);
  });

  it("leaves a startup reopen running when the replay doesn't start", async () => {
    useApp.getState().set({ connected: true });
    useSavedFleets.getState().set({ lastOpen: ["udp:14550", "udp:14551", "udp:14552"] });
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, links: ["udp:14550"], url: "udp:14550" });
    let release!: () => void;
    core.addLink.mockResolvedValue(undefined);
    core.addLink.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    holdOpenLinks(true);
    const restore = restoreOtherLinks("udp:14550", ["udp:14550", "udp:14551", "udp:14552"]);
    await keepLinksForReplay();
    // The user cancels the file picker.
    dropLinksForReplay();
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, links: ["udp:14550", "udp:14551", "udp:14552"], url: "udp:14550" });
    release();
    await restore;
    expect(core.addLink.mock.calls.map((c) => c[0])).toEqual(["udp:14551", "udp:14552"]);
    expect(useSavedFleets.getState().lastOpen).toEqual(["udp:14550", "udp:14551", "udp:14552"]);
  });

  it("does not keep anything when a replay is already playing", async () => {
    useSavedFleets.getState().set({ beforeReplay: live });
    core.linkInfo.mockResolvedValueOnce({ connected: true, demo: false, links: [replay], url: replay });
    await keepLinksForReplay();
    expect(useSavedFleets.getState().beforeReplay).toEqual(live);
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
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, links: f.links });
    await openFleet(f);
    // Picked by the user, so vehicles there join the fleet (adopt).
    expect(core.connect).toHaveBeenCalledWith("udp:14550", true);
    expect(core.addLink.mock.calls).toEqual([[`uavlink:${a}`, true], [`uavlink:${b}`, true]]);
    expect(useApp.getState().connected).toBe(true);
    expect(useSavedFleets.getState().lastOpen).toEqual(f.links);
  });

  it("when the first link fails, the next one becomes the main link", async () => {
    const f = saveFleet("Mission", ["serial:COM9:57600", "udp:14550", "udp:14551"])!;
    core.connect.mockImplementation(async (u: string) => {
      if (u.startsWith("serial")) throw new Error("no such port");
    });
    core.addLink.mockResolvedValue(undefined);
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, links: ["udp:14550", "udp:14551"] });
    await openFleet(f);
    expect(core.connect.mock.calls.map((c) => c[0])).toEqual(["serial:COM9:57600", "udp:14550"]);
    expect(core.addLink).toHaveBeenCalledWith("udp:14551", true);
  });

  it("count every armed vehicle of the fleet when leaving the links, not only the active one", () => {
    expect(safety.anyArmedNow()).toBe(false);
    useFleet.setState({ vehicles: [{ sysid: 2, armed: true } as never] });
    expect(safety.anyArmedNow()).toBe(true);
    useFleet.setState({ vehicles: [] });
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

  it("refuse a file with more links than a fleet holds", () => {
    const links = Array.from({ length: 33 }, (_, i) => `udp:${14550 + i}`);
    expect(() => fleetFromFile(JSON.stringify({ format: "mavcraft-fleet", version: 1, name: "Big", links }))).toThrow();
  });

  it("name a fleet so it never replaces one already saved", () => {
    saveFleet("Fleet 1", ["udp:14550"]);
    expect(uniqueFleetName("fleet 1", useSavedFleets.getState().fleets)).toBe("fleet 1 (2)");
    expect(uniqueFleetName("Other", useSavedFleets.getState().fleets)).toBe("Other");
  });
});

describe("connection names in fleets", () => {
  it("saves, writes and reads back the names of non-UAVcast links", () => {
    useApp.getState().setSettings({ linkNames: { "udp:14550": "Plane" } });
    const f = saveFleet("Names", ["udp:14550", "udp:14551"])!;
    expect(f.names).toEqual({ "udp:14550": "Plane" });
    const back = fleetFromFile(JSON.stringify(fleetToFile(f)));
    expect(back.names).toEqual({ "udp:14550": "Plane" });
  });

  it("names a link as it is called now, else as it was called when the fleet was saved", () => {
    const f = { drones: [{ id: a, name: "DF1" }], names: { "serial:COM5:57600": "Boat" } };
    useApp.getState().setSettings({ uavcastDrones: [{ id: a, name: "New name" }], linkNames: {} });
    expect(fleetLinkName(f, `uavlink:${a}`)).toBe("New name");
    useApp.getState().setSettings({ uavcastDrones: [] });
    expect(fleetLinkName(f, `uavlink:${a}`)).toBe("DF1");
    expect(fleetLinkName(f, "serial:COM5:57600")).toBe("Boat");
    expect(fleetLinkName(f, "udpin:0.0.0.0:14550")).toBe("");
  });

  it("drops names for links the file does not hold", () => {
    const text = JSON.stringify({ format: "mavcraft-fleet", version: 1, name: "X", links: ["udp:14550"], drones: [], names: { "udp:14550": "A", "udp:9": "B", [`uavlink:${a}`]: "C" } });
    expect(fleetFromFile(text).names).toEqual({ "udp:14550": "A" });
  });

  it("opening a fleet gives its links their names", async () => {
    useApp.getState().setSettings({ linkNames: {} });
    core.connect.mockResolvedValue(undefined);
    core.linkInfo.mockResolvedValue({ links: ["udp:14550"], connected: true, demo: false });
    const f = saveFleet("Named", ["udp:14550"], { drones: [], names: { "udp:14550": "Plane" } })!;
    await openFleet(f);
    expect(useApp.getState().settings.linkNames).toEqual({ "udp:14550": "Plane" });
  });

  it("opening a fleet keeps a name given since it was saved", async () => {
    core.connect.mockResolvedValue(undefined);
    core.linkInfo.mockResolvedValue({ links: ["udp:14550"], connected: true, demo: false });
    const f = saveFleet("Renamed", ["udp:14550", `uavlink:${a}`, `uavlink:${b}`], { drones: [{ id: a, name: "DF1" }, { id: b, name: "DF2" }], names: { "udp:14550": "Plane" } })!;
    // One renamed by hand, one that goes by its board name again.
    useApp.getState().setSettings({ linkNames: { "udp:14550": "Glider" }, uavcastDrones: [{ id: a, name: "Osprey" }, { id: b, name: "", boardName: "Kestrel" }] });
    const shown = f.links.map((u) => fleetLinkName(f, u));
    await openFleet(f);
    expect(f.links.map(linkName)).toEqual(shown);
    expect(shown).toEqual(["Glider", "Osprey", "Kestrel"]);
  });
});

describe("updating a fleet after changes", () => {
  const openIt = async (links: string[]) => {
    const f = saveFleet("DF Fleet", links)!;
    core.connect.mockResolvedValue(undefined);
    core.addLink.mockResolvedValue(undefined);
    core.linkInfo.mockResolvedValue({ connected: true, demo: false, links });
    await openFleet(f);
    return f;
  };

  it("remembers the fleet that is open until the user leaves its links", async () => {
    const f = await openIt(["udp:14550"]);
    expect(useSavedFleets.getState().loadedId).toBe(f.id);
    forgetOpenLinks();
    expect(useSavedFleets.getState().loadedId).toBe("");
  });

  it("overwrites the picked fleet by id, renamed or not, and keeps it open", async () => {
    const f = await openIt(["udp:14550"]);
    saveFleet("Other", ["udp:9000"]);
    const up = saveFleet("DF Fleet v2", ["udp:14550", `uavlink:${a}`], { id: f.id })!;
    expect(up.id).toBe(f.id);
    const { fleets, loadedId } = useSavedFleets.getState();
    expect(fleets.map((x) => x.name).sort()).toEqual(["DF Fleet v2", "Other"]);
    expect(loadedId).toBe(f.id);
    expect(fleetChanges(f, up.links)).toEqual({ added: [`uavlink:${a}`], removed: [] });
  });

  it("renaming onto another fleet's name replaces that fleet, so names stay unique", () => {
    const one = saveFleet("One", ["udp:1"])!;
    saveFleet("Two", ["udp:2"]);
    saveFleet("two", ["udp:3"], { id: one.id });
    const { fleets } = useSavedFleets.getState();
    expect(fleets).toHaveLength(1);
    expect(fleets[0]).toMatchObject({ id: one.id, name: "two", links: ["udp:3"] });
  });

  it("a fleet whose links all fail to open is not marked open", async () => {
    const f = saveFleet("Dead", ["udp:1"])!;
    core.connect.mockRejectedValue(new Error("no"));
    core.linkInfo.mockResolvedValue({ connected: false, demo: false, links: [] });
    await openFleet(f);
    expect(useSavedFleets.getState().loadedId).toBe("");
  });

  it("deleting the open fleet forgets it is open", async () => {
    const f = await openIt(["udp:14550"]);
    deleteFleet(f.id);
    expect(useSavedFleets.getState().loadedId).toBe("");
  });

  it("a fleet opened from a file remembers it, and Update writes it back", async () => {
    const text = JSON.stringify(fleetToFile({ name: "DF Fleet", links: ["udp:14550"], drones: [] }));
    core.fleetFileOpen.mockResolvedValue({ path: "C:\\fleets\\DF Fleet.json", text });
    const f = (await importFleet())!;
    expect(f.file).toBe("C:\\fleets\\DF Fleet.json");
    // Opening the same file again refreshes that fleet instead of adding "DF Fleet (2)".
    await importFleet();
    expect(useSavedFleets.getState().fleets).toHaveLength(1);
    const up = saveFleet(f.name, ["udp:14550", "udp:14551"], { id: f.id })!;
    expect(up.file).toBe(f.file);
    core.fleetFileWrite.mockResolvedValue(undefined);
    expect(await writeFleetFile(up)).toBe(true);
    const [path, written] = core.fleetFileWrite.mock.calls[0];
    expect(path).toBe(f.file);
    expect(fleetFromFile(written).links).toEqual(["udp:14550", "udp:14551"]);
  });

  it("a file that can't be written is reported, the fleet stays saved", async () => {
    const f = saveFleet("X", ["udp:1"], { file: "/gone/x.json" })!;
    core.fleetFileWrite.mockRejectedValue(new Error("not found"));
    expect(await writeFleetFile(f)).toBe(false);
    expect(useSavedFleets.getState().fleets[0].file).toBe("/gone/x.json");
  });

  it("Save to file starts at the fleet's file and remembers where it went", async () => {
    const f = saveFleet("DF Fleet", ["udp:1"], { file: "/old/DF Fleet.json" })!;
    core.fleetFileSaveAs.mockResolvedValue("/new/df.json");
    expect(await exportFleet(f)).toBe("/new/df.json");
    expect(core.fleetFileSaveAs.mock.calls[0][1]).toBe("/old/DF Fleet.json");
    expect(useSavedFleets.getState().fleets[0].file).toBe("/new/df.json");
  });
});
