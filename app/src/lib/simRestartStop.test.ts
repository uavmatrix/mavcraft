// Stop all pressed while a simulator restarts: the restart finishes first
// and Stop then closes the restarted link, so no link is left reconnecting to
// a simulator that was stopped. A restart that was stopped on the way says
// nothing (the user asked for it).
import { beforeEach, describe, expect, it, vi } from "vitest";

const log: string[] = [];
let restartResult: () => Promise<unknown>;
let listed: unknown[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: { instance?: number }) => {
    log.push(`${cmd}:${args?.instance ?? "all"}`);
    if (cmd === "sitl_restart") return restartResult();
    if (cmd === "sitl_list") return listed;
    return undefined;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./core", () => ({
  core: {
    removeLink: async (u: string) => void log.push(`remove:${u}`),
    addLink: async (u: string) => void log.push(`add:${u}`),
    connect: async (u: string) => void log.push(`connect:${u}`),
  },
  onCoreEvent: () => () => {},
  subscribeFleet: () => () => {},
}));
vi.mock("./offline", () => ({ groundElevation: async () => 10 }));

import { restartSim, stopSim, useSim, type SimInstance } from "./sitl";
import { useApp } from "./store";

const sim = (instance: number) => ({ instance, sysid: instance + 2, url: `tcpout:127.0.0.1:${5760 + 10 * instance}`, model: "quad", autopilot: "ardupilot", version: null, channel: null, alive: true, pid: 1 }) as SimInstance;

beforeEach(() => {
  log.length = 0;
  useSim.setState({ running: [sim(0), sim(1)] });
  listed = [sim(0), sim(1)];
  useApp.setState({ connected: true });
});

describe("restart and stop", () => {
  it("stop all waits for a restart, then closes the restarted link", async () => {
    let done!: () => void;
    restartResult = () => new Promise((ok) => (done = () => ok(sim(0))));
    const restart = restartSim(0);
    await vi.waitFor(() => expect(log).toContain("sitl_restart:0"));
    const stop = stopSim();
    await new Promise((r) => setTimeout(r, 10));
    expect(log).not.toContain("sitl_stop:all");
    done();
    await Promise.all([restart, stop]);
    const add = log.indexOf("add:tcpout:127.0.0.1:5760");
    expect(add).toBeGreaterThan(-1);
    expect(log.lastIndexOf("remove:tcpout:127.0.0.1:5760")).toBeGreaterThan(add);
    expect(log.indexOf("sitl_stop:all")).toBeGreaterThan(add);
  });

  it("a restart stopped on the way neither reconnects nor shows an error", async () => {
    restartResult = () => Promise.reject({ code: "sitl_stopped" });
    const toast = vi.fn();
    useApp.setState({ toast } as never);
    await restartSim(1);
    expect(log.some((l) => l.startsWith("add:"))).toBe(false);
    expect(toast).not.toHaveBeenCalled();
  });

  it("a restart queued behind Stop does nothing", async () => {
    restartResult = async () => sim(1);
    listed = [sim(0)];
    const stop = stopSim(1);
    // Stop took it out of the list before the restart's turn.
    const restart = restartSim(1);
    await Promise.all([stop, restart]);
    expect(log).not.toContain("sitl_restart:1");
  });

  it("stop closes the links of what really runs, not a stale list", async () => {
    // A poll during a restart left Sim 1 out of the drawer's list.
    useSim.setState({ running: [sim(1)] });
    await stopSim();
    expect(log).toContain("remove:tcpout:127.0.0.1:5760");
    expect(log).toContain("remove:tcpout:127.0.0.1:5770");
  });
});
