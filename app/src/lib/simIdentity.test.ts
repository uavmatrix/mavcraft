// A built-in simulator must never look like, or let in, a real drone (Bernt,
// 12 Dec 2026: sim 1 got system id 1 and showed up as his drone "DF3").
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { cmd: string; args: unknown }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    if (cmd === "sitl_start") {
      const taken = [...((args as { req: { avoidSysids: number[] } }).req.avoidSysids ?? [])];
      // As the core picks them (sitl::pick_sysids): the usual id unless taken, else the lowest free one.
      const pick = (usual: number) => {
        let id = usual;
        if (taken.includes(id)) for (id = 1; taken.includes(id); id++);
        taken.push(id);
        return id;
      };
      return [0, 1].map((i) => ({ instance: i, sysid: pick(i + 1), url: `tcpout:127.0.0.1:${5760 + 10 * i}` }));
    }
    if (cmd === "sitl_list") return [];
    return undefined;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
const linkCalls: { fn: string; url: string; adopt?: boolean; only?: number }[] = [];
vi.mock("./core", () => ({
  core: {
    connect: async (url: string, adopt?: boolean, only?: number) => void linkCalls.push({ fn: "connect", url, adopt, only }),
    addLink: async (url: string, adopt?: boolean, only?: number) => void linkCalls.push({ fn: "addLink", url, adopt, only }),
    disconnect: async () => {},
  },
  onCoreEvent: () => () => {},
  subscribeFleet: () => () => {},
}));
vi.mock("./offline", () => ({ groundElevation: async () => 10 }));

import { DEFAULT_SETTINGS, useApp } from "./store";
import { setVehicleMeta, useFleet, vehicleName } from "./fleet";
import type { FleetVehicle } from "./core";
import { realVehicleIds, startSim } from "./sitl";
import { simLinks, simNumber } from "./simLinks";
import { videoOwner } from "./videoOwner";

const vehicle = (sysid: number, link: string) => ({ sysid, link, active: false, class: "plane" }) as unknown as FleetVehicle;

beforeEach(() => {
  calls.length = 0;
  linkCalls.length = 0;
  simLinks.clear();
  useApp.setState({ connected: false, settings: { ...DEFAULT_SETTINGS, paired: [1, 3, 4], vehicleMeta: { 1: { name: "DF3" } } } } as never);
  useFleet.setState({ vehicles: [], pairing: { candidates: [], free_sysid: 2, taken_sysids: [], second_links: [] } });
});

describe("built-in simulator identity", () => {
  it("knows every id a real drone uses", () => {
    useApp.getState().setSettings({ vehicleMeta: { 1: { name: "DF3" }, 9: { color: "#fff" } }, videoVehicle: { "udp://0.0.0.0:5600": 12 } });
    useFleet.setState({
      vehicles: [vehicle(20, "udpin:0.0.0.0:14550"), vehicle(2, "tcpout:127.0.0.1:5770")],
      pairing: { candidates: [{ sysid: 30, link: "udpin:0.0.0.0:14550" } as never], free_sysid: 2, taken_sysids: [], second_links: [] },
    });
    simLinks.set("tcpout:127.0.0.1:5770", 2);
    // 2 is a running simulator, not a real drone.
    expect(realVehicleIds()).toEqual([1, 3, 4, 9, 12, 20, 30]);
  });

  it("starts simulators clear of real ids and pins each link to its own simulator", async () => {
    expect(await startSim()).toBe(true);
    const req = calls.find((c) => c.cmd === "sitl_start")!.args as { req: { avoidSysids: number[] } };
    expect(req.req.avoidSysids).toEqual([1, 3, 4]);
    // Instance 0 would have been id 1 (DF3's): it gets 2, so instance 1 gets 5.
    expect(linkCalls).toEqual([
      { fn: "connect", url: "tcpout:127.0.0.1:5760", adopt: false, only: 2 },
      { fn: "addLink", url: "tcpout:127.0.0.1:5770", adopt: false, only: 5 },
    ]);
  });

  it("names a simulator 'Sim n', never after a real drone or a link", () => {
    simLinks.set("tcpout:127.0.0.1:5760", 5);
    useFleet.setState({ vehicles: [vehicle(5, "tcpout:127.0.0.1:5760"), { ...vehicle(6, "tcpout:127.0.0.1:5790"), sim: true }, vehicle(1, "tcpout:127.0.0.1:5770")] });
    expect(vehicleName(5)).toBe("Sim 1");
    // A pop-out window knows it from the core's flag.
    expect(vehicleName(6)).toBe("Sim 4");
    expect(simNumber("tcpout:127.0.0.1:5790")).toBe(4);
    // The same address typed in by the user is not a simulator: its own name stays.
    expect(vehicleName(1)).toBe("DF3");
  });

  it("takes its usual id back after a restart, named or not", () => {
    useApp.getState().setSettings({ paired: [], videoVehicle: {}, vehicleMeta: {} });
    simLinks.set("tcpout:127.0.0.1:5760", 1);
    useFleet.setState({ vehicles: [vehicle(1, "tcpout:127.0.0.1:5760"), { ...vehicle(2, "udpin:127.0.0.1:14600"), on_sim_link: true }, vehicle(3, "replay:/logs/a.tlog"), vehicle(4, "udpin:127.0.0.1:14550")] });
    for (const id of [1, 2, 3, 4]) setVehicleMeta(id, { name: `Name ${id}` });
    // In a new run nothing is connected and no simulator link is known.
    simLinks.clear();
    useFleet.setState({ vehicles: [] });
    // A real drone forwarded on this computer keeps its id, also when unpaired.
    expect(realVehicleIds()).toEqual([4]);
  });

  it("never gives a real drone's video to a simulator", () => {
    useFleet.setState({ vehicles: [{ ...vehicle(5, "tcpout:127.0.0.1:5760"), sim: true }] });
    expect(videoOwner("udp://0.0.0.0:5600")).toBeNull();
    useFleet.setState({ vehicles: [vehicle(1, "udpin:0.0.0.0:14550")] });
    expect(videoOwner("udp://0.0.0.0:5600")?.sysid).toBe(1);
  });
});

describe("a configured ground station id", () => {
  it("is never given to a simulator", () => {
    useApp.getState().setSettings({ gcsSysid: 2 });
    expect(realVehicleIds()).toEqual([1, 2, 3, 4]);
  });
});
