import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHold } from "./setupVehicle";
import { sampleTelemetry } from "./hudLayout";
import { useApp } from "./store";
import { useFleet } from "./fleet";
import type { FleetVehicle } from "./core";
import { noteMotorTest, propsOff, sayPropsOff } from "./propsOff";

const drone = (sysid: number, armed = false) => useApp.setState({ connected: true, linkUrl: "udpin:0.0.0.0:14550", t: { ...sampleTelemetry(0), sysid, armed } });

describe("propellers removed", () => {
  beforeEach(() => {
    useApp.setState({ connected: false });
    useHold.setState({ held: null });
    drone(1);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts for the drone it was said of, on every page, and not for another", () => {
    expect(propsOff()).toBe(false);
    sayPropsOff("props", true);
    expect(propsOff()).toBe(true);
    // A rover's wheels are another thing.
    expect(propsOff("wheels")).toBe(false);
    drone(2);
    expect(propsOff()).toBe(false);
    drone(1);
    expect(propsOff()).toBe(true);
    sayPropsOff("props", false);
    expect(propsOff()).toBe(false);
  });

  it("is asked again after a new connection: another drone can have the same id", () => {
    sayPropsOff("props", true);
    useApp.setState({ connected: false });
    drone(1);
    expect(propsOff()).toBe(false);
  });

  it("stays said when another drone's link, the first one, is closed", () => {
    useFleet.setState({ links: ["a", "b"], vehicles: [{ sysid: 1, link: "b" }, { sysid: 2, link: "a" }] as FleetVehicle[] });
    useApp.setState({ linkUrl: "a" });
    sayPropsOff("props", true);
    useFleet.setState({ links: ["b"] });
    useApp.setState({ linkUrl: "b" });
    expect(propsOff()).toBe(true);
    // Its own link closed: another drone may come next.
    useFleet.setState({ links: ["c"] });
    useApp.setState({ linkUrl: "c" });
    expect(propsOff()).toBe(false);
    useFleet.setState({ links: [], vehicles: [] });
  });

  it("is asked again after arming for a flight, not after a motor test", () => {
    vi.useFakeTimers();
    sayPropsOff("props", true);
    // The hold lasts longer than the test.
    useHold.setState({ held: { sysid: 1, kinds: ["motorTest"] } });
    noteMotorTest(2000);
    vi.advanceTimersByTime(3000);
    drone(1, true);
    drone(1);
    expect(propsOff()).toBe(true);
    vi.advanceTimersByTime(3000);
    drone(1, true);
    drone(1);
    expect(propsOff()).toBe(false);
  });

  it("stays through a calibration that runs the motors, up to the heartbeat after it", () => {
    vi.useFakeTimers();
    sayPropsOff("props", true);
    useHold.setState({ held: { sysid: 1, kinds: ["compassMot"] } });
    drone(1, true);
    expect(propsOff()).toBe(true);
    useHold.setState({ held: null });
    drone(1, true);
    expect(propsOff()).toBe(true);
    vi.advanceTimersByTime(3000);
    drone(1, true);
    expect(propsOff()).toBe(false);
  });

  it("is asked again for a drone that flew, or left, while another was shown", () => {
    // Past the tests above.
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    const fleet = (...ids: [sysid: number, armed?: boolean][]) => useFleet.setState({ vehicles: ids.map(([sysid, armed = false], i) => ({ sysid, armed, active: i === 0 }) as FleetVehicle) });
    fleet([1], [2]);
    sayPropsOff("props", true);
    fleet([2], [1]);
    fleet([1], [2]);
    expect(propsOff()).toBe(true);
    fleet([2], [1, true]);
    fleet([1], [2]);
    expect(propsOff()).toBe(false);
    sayPropsOff("props", true);
    // Its link closed, and a drone with the same id comes in on another.
    fleet([2]);
    fleet([1], [2]);
    expect(propsOff()).toBe(false);
    fleet();
  });
});
