import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The deep link fills the store and opens (or holds) the Add-vehicle panel.
const { openAddDrone, toast, setSettings, setFold, state } = vi.hoisted(() => ({
  openAddDrone: vi.fn(),
  toast: vi.fn(),
  setSettings: vi.fn(),
  setFold: vi.fn(),
  state: { addDronePrefill: null as unknown, vehicles: [] as { armed: boolean }[], connected: false, demo: false, addDrone: false },
}));
vi.mock("./fleet", () => ({
  openAddDrone,
  useFleet: {
    getState: () => ({
      vehicles: state.vehicles,
      addDrone: state.addDrone,
      set: (p: { addDronePrefill?: unknown }) => Object.assign(state, p),
    }),
  },
}));
vi.mock("./store", () => ({ useApp: { getState: () => ({ toast, setSettings, connected: state.connected, demo: state.demo }) } }));
vi.mock("./folds", () => ({ setFold }));
vi.mock("../i18n", () => ({ default: { t: (k: string) => k } }));

import { handleUavcastLinkUrl } from "./uavcastLink";

const ID = "a".repeat(64);

describe("handleUavcastLinkUrl", () => {
  // The toast is rate-limited across calls, so jump the clock well past the
  // window at the start of each test (and freeze it within a test).
  let clock = 1_000_000;
  beforeEach(() => {
    openAddDrone.mockClear();
    toast.mockClear();
    setSettings.mockClear();
    setFold.mockClear();
    state.addDronePrefill = null;
    state.vehicles = [];
    state.connected = false;
    state.demo = false;
    state.addDrone = false;
    clock += 1_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(clock);
  });
  afterEach(() => vi.useRealTimers());

  it("fills in only the Connect ID (never a name), shows the UAVcast tab, opens the panel", () => {
    expect(handleUavcastLinkUrl(`uavcast-link:${ID}?name=Evil`)).toBe(true);
    expect(state.addDronePrefill).toBe(ID);
    expect(setSettings).toHaveBeenCalledWith({ connectTab: "uavcast" });
    expect(openAddDrone).toHaveBeenCalledTimes(1);
  });

  it("does not steal the tab if the panel is already open (user may be typing another connection)", () => {
    state.addDrone = true;
    expect(handleUavcastLinkUrl(`uavcast-link:${ID}`)).toBe(true);
    expect(state.addDronePrefill).toBe(ID);
    expect(setSettings).not.toHaveBeenCalled();
    expect(openAddDrone).toHaveBeenCalledTimes(1);
  });

  it("opens the section it fills in, which the user may have closed", () => {
    handleUavcastLinkUrl(`uavcast-link:${ID}`);
    expect(setFold).toHaveBeenCalledWith("link.connect", true);
  });

  it("opens during the demo too: its drones are nobody's", () => {
    Object.assign(state, { connected: true, demo: true, vehicles: [{ armed: true }] });
    handleUavcastLinkUrl(`uavcast-link:${ID}`);
    expect(openAddDrone).toHaveBeenCalledTimes(1);
    expect(setFold).toHaveBeenCalledWith("link.switch", true);
    expect(toast).not.toHaveBeenCalled();
  });

  it("accepts the scheme with a double slash", () => {
    expect(handleUavcastLinkUrl(`uavcast-link://${ID}`)).toBe(true);
    expect(state.addDronePrefill).toBe(ID);
  });

  it("does not connect, only fills in — openAddDrone never connects", () => {
    // The handler must never touch a connect path; it only sets the prefill
    // and opens/holds the panel. The user presses Connect themselves.
    handleUavcastLinkUrl(`uavcast-link:${ID}`);
    expect(openAddDrone).toHaveBeenCalledTimes(1);
  });

  it("while armed, does not cover the flight controls — holds the ID and toasts", () => {
    state.vehicles = [{ armed: true }];
    expect(handleUavcastLinkUrl(`uavcast-link:${ID}`)).toBe(true);
    expect(state.addDronePrefill).toBe(ID);
    expect(openAddDrone).not.toHaveBeenCalled();
    expect(setSettings).not.toHaveBeenCalled(); // never steal the tab mid-flight
    expect(toast).toHaveBeenCalledWith("info", "uavlink.linkReady");
  });

  it("while connected but disarmed, also holds the ID instead of opening", () => {
    state.connected = true;
    expect(handleUavcastLinkUrl(`uavcast-link:${ID}`)).toBe(true);
    expect(state.addDronePrefill).toBe(ID);
    expect(openAddDrone).not.toHaveBeenCalled();
    expect(setSettings).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("rate-limits the toast so a page can't spam the view", () => {
    state.connected = true;
    handleUavcastLinkUrl(`uavcast-link:${ID}`);
    handleUavcastLinkUrl(`uavcast-link:${"b".repeat(64)}`);
    handleUavcastLinkUrl(`uavcast-link:${ID}`);
    expect(toast).toHaveBeenCalledTimes(1);
    // The latest ID is still held for the user to review.
    expect(state.addDronePrefill).toBe(ID);
  });

  it("ignores a malformed link and changes nothing", () => {
    expect(handleUavcastLinkUrl("uavcast-link:nothex")).toBe(false);
    expect(handleUavcastLinkUrl(`uavcast-link:${"a".repeat(32)}`)).toBe(false);
    expect(handleUavcastLinkUrl("file:///tmp/log.bin")).toBe(false);
    expect(state.addDronePrefill).toBeNull();
    expect(openAddDrone).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });
});
