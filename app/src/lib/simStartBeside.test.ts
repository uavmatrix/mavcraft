// Starting one more simulator joins the ones already connected, also when a
// real vehicle's link is the first in the list: it replaced every link then.
import { beforeEach, expect, it, vi } from "vitest";

const log: string[] = [];
const REAL = "tcpout:192.168.1.10:5760";
const RUNS = "tcpout:127.0.0.1:5790";
const NEW = "tcpout:127.0.0.1:5780";
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "sitl_start" ? [{ instance: 2, sysid: 3, url: "tcpout:127.0.0.1:5780" }] : [])),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./core", () => ({
  core: {
    addLink: async (u: string) => void log.push(`add:${u}`),
    connect: async (u: string) => void log.push(`connect:${u}`),
    disconnect: async () => void log.push("disconnect"),
  },
  onCoreEvent: () => () => {},
  subscribeFleet: () => () => {},
}));
vi.mock("./offline", () => ({ groundElevation: async () => 10 }));

import { useFleet } from "./fleet";
import { simLinks } from "./simLinks";
import { startSim } from "./sitl";
import { useApp } from "./store";

beforeEach(() => {
  log.length = 0;
  simLinks.clear();
  useApp.setState({ connected: true, linkUrl: REAL });
});

it("adds the simulator while another one is connected", async () => {
  simLinks.set(RUNS, 4);
  useFleet.setState({ links: [REAL, RUNS] });
  expect(await startSim()).toBe(true);
  expect(log).toEqual([`add:${NEW}`]);
});

it("replaces the link when no simulator is connected", async () => {
  useFleet.setState({ links: [REAL] });
  expect(await startSim()).toBe(true);
  expect(log).toEqual(["disconnect", `connect:${NEW}`]);
});
