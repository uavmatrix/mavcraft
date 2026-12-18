// The Simulator drawer's autopilot picker: PX4 frames apart from ArduPilot's,
// switching keeps the kind of vehicle where PX4 has one.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

import { autopilotOf, classAvailable, framesOf, pickAutopilot, simHeading, useSim, useSimPrefs, type SimInfo } from "./sitl";

const info = (host: SimInfo["host"], programs: SimInfo["programs"]): SimInfo => ({
  host,
  programs,
  maxInstances: 32,
  px4Version: "v1.18.0",
  frames: [
    { model: "quad", class: "multirotor", program: "copter", autopilot: "ardupilot" },
    { model: "plane", class: "plane", program: "plane", autopilot: "ardupilot" },
    { model: "heli", class: "heli", program: "heli", autopilot: "ardupilot" },
    { model: "px4-quadx", class: "multirotor", program: "px4", autopilot: "px4" },
    { model: "px4-hex", class: "multirotor", program: "px4", autopilot: "px4" },
    { model: "px4-airplane", class: "plane", program: "px4", autopilot: "px4" },
  ],
});

describe("simulator autopilots", () => {
  beforeEach(() => useSimPrefs.getState().set({ model: "quad", autopilot: "ardupilot", heading: 90, useBinary: false }));

  it("lists each autopilot's frames apart", () => {
    const i = info("linux-x64", ["copter", "plane", "heli", "px4"]);
    expect(framesOf(i, "multirotor").map((f) => f.model)).toEqual(["quad"]);
    expect(framesOf(i, "multirotor", "px4").map((f) => f.model)).toEqual(["px4-quadx", "px4-hex"]);
    expect(autopilotOf(i, "px4-hex")).toBe("px4");
    expect(autopilotOf(null, "px4-rover")).toBe("px4");
  });

  it("offers only the classes PX4 simulates", () => {
    const i = info("linux-x64", ["copter", "plane", "heli", "px4"]);
    expect(classAvailable(i, "heli", false, "px4")).toBe(false);
    expect(classAvailable(i, "plane", false, "px4")).toBe(true);
  });

  it("on a Mac, PX4 downloads while ArduPilot needs an own build", () => {
    const i = info("mac", ["px4"]);
    expect(classAvailable(i, "multirotor", false, "px4")).toBe(true);
    expect(classAvailable(i, "multirotor", false, "ardupilot")).toBe(false);
    expect(classAvailable(i, "multirotor", true, "ardupilot")).toBe(true);
  });

  it("on Windows, PX4 can't use an own build (it runs the download in WSL)", () => {
    const i = info("windows", ["copter", "plane", "heli", "px4"]);
    expect(classAvailable(i, "multirotor", true, "px4")).toBe(false);
    expect(classAvailable(i, "multirotor", false, "px4")).toBe(true);
  });

  it("switching keeps the kind of vehicle, and PX4 starts facing north", () => {
    const i = info("linux-x64", ["copter", "plane", "heli", "px4"]);
    useSim.getState().set({ info: i });
    useSimPrefs.getState().set({ model: "plane" });
    pickAutopilot(i, "px4");
    expect(useSimPrefs.getState().model).toBe("px4-airplane");
    expect(simHeading()).toBe(0);
    useSimPrefs.getState().set({ model: "heli" });
    pickAutopilot(i, "px4");
    // No PX4 helicopter: its first frame.
    expect(useSimPrefs.getState().model).toBe("px4-quadx");
    pickAutopilot(i, "ardupilot");
    expect(useSimPrefs.getState().model).toBe("quad");
    expect(simHeading()).toBe(90);
  });
});

describe("download progress text", () => {
  it("names the PX4 stages", async () => {
    const { progressText } = await import("./sitl");
    expect(progressText({ stage: "unpack", done: 0, total: 0, vehicle: 0, of: 0 } as never)).toBe("Unpacking the simulator");
    expect(progressText({ stage: "wsl", done: 0, total: 0, vehicle: 0, of: 0 } as never)).toBe("Checking WSL");
    expect(progressText({ stage: "sitl", done: 1e6, total: 3e6, vehicle: 0, of: 0 } as never)).toBe("Downloading the simulator · 1.0 / 3.0 MB");
  });
});
