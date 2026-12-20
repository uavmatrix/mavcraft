// ArduPilot and PX4 keep their own extra words and own build: switching
// autopilot must never hand one the other's ("--rate 400" to PX4, a PX4
// bin/px4 to ArduPilot).
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { cmd: string; args: unknown }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    if (cmd === "sitl_start") return [{ instance: 0, sysid: 1, url: "tcpout:127.0.0.1:5760" }];
    if (cmd === "sitl_list") return [];
    return undefined;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("./core", () => ({
  core: { connect: async () => {}, addLink: async () => {}, disconnect: async () => {} },
  onCoreEvent: () => () => {},
  subscribeFleet: () => () => {},
}));
vi.mock("./offline", () => ({ groundElevation: async () => 10 }));

import { setSimOwn, simOwn, startSim, useSim, useSimPrefs, type SimInfo } from "./sitl";

const info = {
  host: "linux-x64",
  programs: ["copter", "px4"],
  frames: [
    { model: "quad", class: "multirotor", program: "copter", autopilot: "ardupilot" },
    { model: "px4-quadx", class: "multirotor", program: "px4", autopilot: "px4" },
  ],
} as unknown as SimInfo;

type Req = { req: { extra: string; binary: string | null; model: string } };
const lastStart = () => (calls.filter((c) => c.cmd === "sitl_start").at(-1)!.args as Req).req;

beforeEach(() => {
  calls.length = 0;
  useSim.setState({ info, starting: false, planToFly: null, running: [] });
  useSimPrefs.getState().set({ extra: "", binary: "", useBinary: false, px4Extra: "", px4Binary: "", px4UseBinary: false });
});

describe("simulator extra words and own build per autopilot", () => {
  it("keeps each autopilot's own", () => {
    setSimOwn("ardupilot", { extra: "--rate 400", useBinary: true, binary: "/ap/arducopter" });
    setSimOwn("px4", { extra: "MPC_XY_VEL_MAX=8" });
    const p = useSimPrefs.getState();
    expect(simOwn(p, "ardupilot")).toEqual({ extra: "--rate 400", binary: "/ap/arducopter", useBinary: true });
    expect(simOwn(p, "px4")).toEqual({ extra: "MPC_XY_VEL_MAX=8", binary: "", useBinary: false });
  });

  it("starts PX4 with PX4's words and its download, not ArduPilot's", async () => {
    setSimOwn("ardupilot", { extra: "--rate 400", useBinary: true, binary: "/ap/arducopter" });
    setSimOwn("px4", { extra: "MPC_XY_VEL_MAX=8" });
    useSimPrefs.getState().set({ model: "px4-quadx", autopilot: "px4" });
    expect(await startSim()).toBe(true);
    expect(lastStart().extra).toBe("MPC_XY_VEL_MAX=8");
    expect(lastStart().binary).toBeNull();
  });

  it("starts ArduPilot with its own build and words, not PX4's", async () => {
    setSimOwn("ardupilot", { extra: "--rate 400" });
    setSimOwn("px4", { extra: "MPC_XY_VEL_MAX=8", useBinary: true, binary: "/px4/bin/px4" });
    useSimPrefs.getState().set({ model: "quad", autopilot: "ardupilot" });
    expect(await startSim()).toBe(true);
    expect(lastStart().extra).toBe("--rate 400");
    expect(lastStart().binary).toBeNull();
  });

  it("starts each autopilot with its own build when both have one", async () => {
    setSimOwn("ardupilot", { useBinary: true, binary: "/ap/arducopter" });
    setSimOwn("px4", { useBinary: true, binary: "/px4/bin/px4" });
    useSimPrefs.getState().set({ model: "px4-quadx", autopilot: "px4" });
    expect(await startSim()).toBe(true);
    expect(lastStart().binary).toBe("/px4/bin/px4");
    useSimPrefs.getState().set({ model: "quad", autopilot: "ardupilot" });
    useSim.setState({ starting: false });
    expect(await startSim()).toBe(true);
    expect(lastStart().binary).toBe("/ap/arducopter");
    // Neither start changed the other autopilot's settings.
    const p = useSimPrefs.getState();
    expect(simOwn(p, "px4").binary).toBe("/px4/bin/px4");
    expect(simOwn(p, "ardupilot").binary).toBe("/ap/arducopter");
  });
});
