import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectAnother, connectTo } from "./connectTo";
import { core, type FleetVehicle } from "./core";
import { resetActiveSwitch, useFleet } from "./fleet";
import { useApp } from "./store";

const URL = "serial:COM5:57600";
const heard = (active: number, ...ids: number[]) => useFleet.setState({ vehicles: ids.map((sysid) => ({ sysid, link: URL, active: sysid === active })) as FleetVehicle[] });

describe("connecting to one of several drones on a link", () => {
  let setActive: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    resetActiveSwitch();
    useApp.setState({ connected: false, linkUrl: URL });
    useFleet.setState({ vehicles: [] });
    vi.spyOn(core, "connect").mockResolvedValue(null as never);
    setActive = vi.spyOn(core, "setActive").mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it("switches to the one that was clicked once it is heard", async () => {
    await connectTo(URL, 7);
    heard(3, 3);
    expect(setActive).not.toHaveBeenCalled();
    heard(3, 3, 7);
    await vi.advanceTimersByTimeAsync(0);
    expect(setActive).toHaveBeenCalledExactlyOnceWith(7);
  });
  it("leaves the drone alone when it is the right one, or the user picked another", async () => {
    await connectTo(URL, 7);
    heard(7, 7, 3);
    heard(3, 7, 3);
    await connectTo(URL, 7);
    heard(3, 3, 4);
    heard(4, 3, 4);
    heard(4, 3, 4, 7);
    await vi.advanceTimersByTimeAsync(0);
    expect(setActive).not.toHaveBeenCalled();
  });
  it("gives up when the link is another one or after a minute", async () => {
    await connectTo(URL, 7);
    heard(3, 3);
    await vi.advanceTimersByTimeAsync(61_000);
    heard(3, 3, 7);
    await connectTo(URL, 7);
    heard(3, 3);
    useApp.setState({ linkUrl: "udpin:0.0.0.0:14550" });
    heard(3, 3, 7);
    await vi.advanceTimersByTimeAsync(0);
    expect(setActive).not.toHaveBeenCalled();
  });
  it("says nothing and remembers nothing when the user picked another link meanwhile", async () => {
    useApp.setState({ toasts: [] });
    const { recentLinks } = useApp.getState().settings;
    vi.spyOn(core, "connect").mockRejectedValue({ code: "cancelled" });
    await connectTo("tcpout:10.0.0.9:5760");
    expect(useApp.getState().toasts).toEqual([]);
    expect(useApp.getState().settings.recentLinks).toEqual(recentLinks);
  });
  it("adding one more drone says nothing when the user disconnected meanwhile, and says any other failure", async () => {
    useApp.setState({ toasts: [] });
    const addLink = vi.spyOn(core, "addLink").mockRejectedValue({ code: "cancelled" });
    expect(await connectAnother("tcpout:10.0.0.9:5760", true)).toBe(false);
    expect(useApp.getState().toasts).toEqual([]);
    addLink.mockRejectedValue({ code: "io", detail: "refused" });
    expect(await connectAnother("tcpout:10.0.0.9:5760", true)).toBe(false);
    expect(useApp.getState().toasts).toHaveLength(1);
    addLink.mockResolvedValue();
    expect(await connectAnother("tcpout:10.0.0.9:5760", true)).toBe(true);
    expect(addLink).toHaveBeenLastCalledWith("tcpout:10.0.0.9:5760", true);
  });
});
