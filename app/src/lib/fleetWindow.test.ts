import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false }));

import { modeMenuSpot } from "../components/FleetPanel";
import { useFleet } from "./fleet";
import type { FleetVehicle } from "./core";
import { applyPick, fleetPoppedOut, onFleetChange, resetWanted, samePick } from "./fleetWindow";
import { FLEET_PAGE, pageOfLabel, pageWindowLabel } from "./pageWindows";

const v = (sysid: number) => ({ sysid }) as FleetVehicle;

describe("Fleet window", () => {
  beforeEach(() => {
    resetWanted();
    useFleet.setState({ vehicles: [], selection: [], follow: null, fitAll: true });
  });

  it("is a page window of its own, restored by its label", () => {
    expect(pageWindowLabel(FLEET_PAGE)).toBe("page-fleet");
    expect(pageOfLabel("page-fleet")).toBe(FLEET_PAGE);
    expect(fleetPoppedOut(["setup:tuning", FLEET_PAGE])).toBe(true);
    expect(fleetPoppedOut(["messages"])).toBe(false);
  });

  it("takes a pick from another window", () => {
    useFleet.setState({ vehicles: [v(1), v(2), v(3)] });
    applyPick({ selection: [2, 3], follow: 2, fitAll: false });
    const f = useFleet.getState();
    expect(f.selection).toEqual([2, 3]);
    expect(f.follow).toBe(2);
    expect(f.fitAll).toBe(false);
  });

  it("selects a vehicle it doesn't know yet once its fleet list catches up", () => {
    useFleet.setState({ vehicles: [v(1), v(2)] });
    applyPick({ selection: [2, 9], follow: null, fitAll: true });
    expect(useFleet.getState().selection).toEqual([2]);
    const prev = useFleet.getState();
    useFleet.setState({ vehicles: [v(1), v(2), v(9)] });
    expect(onFleetChange(useFleet.getState(), prev)).toBeNull();
    expect(useFleet.getState().selection).toEqual([2, 9]);
  });

  it("doesn't send a selection pruned to this window's vehicles", () => {
    useFleet.setState({ vehicles: [v(1), v(2), v(9)] });
    applyPick({ selection: [2, 9], follow: null, fitAll: true });
    const prev = useFleet.getState();
    // An older list without 9, as onFleet prunes it.
    useFleet.setState({ vehicles: [v(1), v(2)], selection: [2] });
    expect(onFleetChange(useFleet.getState(), prev)).toBeNull();
  });

  it("sends a pick the user made here", () => {
    useFleet.setState({ vehicles: [v(1), v(2)] });
    const prev = useFleet.getState();
    useFleet.setState({ selection: [1], follow: 1, fitAll: false });
    expect(onFleetChange(useFleet.getState(), prev)).toEqual({ selection: [1], follow: 1, fitAll: false });
  });

  it("waits with a pick until this window has a fleet", () => {
    applyPick({ selection: [4, 5], follow: 4, fitAll: false });
    expect(useFleet.getState().selection).toEqual([]);
    const prev = useFleet.getState();
    useFleet.setState({ vehicles: [v(4), v(5)] });
    onFleetChange(useFleet.getState(), prev);
    expect(useFleet.getState().selection).toEqual([4, 5]);
  });

  it("leaves the store alone when nothing changed (no echo between windows)", () => {
    useFleet.setState({ vehicles: [v(1)], selection: [1], follow: 1, fitAll: false });
    const before = useFleet.getState().selection;
    applyPick({ selection: [1], follow: 1, fitAll: false });
    expect(useFleet.getState().selection).toBe(before);
    expect(samePick({ selection: [1, 2], follow: null, fitAll: true }, { selection: [2, 1], follow: null, fitAll: true })).toBe(false);
  });

  it("opens the Mode menu where it fits", () => {
    // Plenty of room below: under the button, up to 360 px.
    expect(modeMenuSpot({ left: 10, top: 100, bottom: 130 }, 800, 800)).toEqual({ left: 10, top: 134, maxHeight: 360 });
    // Command bar at the bottom of a window: above the button, no taller than the room.
    expect(modeMenuSpot({ left: 300, top: 480, bottom: 510 }, 480, 560)).toEqual({ left: 272, bottom: 84, maxHeight: 360 });
    expect(modeMenuSpot({ left: 10, top: 200, bottom: 230 }, 480, 300).maxHeight).toBeLessThanOrEqual(188);
  });
});
