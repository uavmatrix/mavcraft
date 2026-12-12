import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false }));

import { useFleet } from "./fleet";
import type { FleetVehicle } from "./core";
import { applyPick, fleetPoppedOut, samePick } from "./fleetWindow";
import { FLEET_PAGE, pageOfLabel, pageWindowLabel } from "./pageWindows";

const v = (sysid: number) => ({ sysid }) as FleetVehicle;

describe("Fleet window", () => {
  beforeEach(() => useFleet.setState({ vehicles: [], selection: [], follow: null, fitAll: true }));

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

  it("drops vehicles this window doesn't know, once it knows some", () => {
    useFleet.setState({ vehicles: [v(1), v(2)] });
    applyPick({ selection: [2, 9], follow: null, fitAll: true });
    expect(useFleet.getState().selection).toEqual([2]);
  });

  it("keeps the whole pick while this window has no fleet yet", () => {
    applyPick({ selection: [4, 5], follow: 4, fitAll: false });
    expect(useFleet.getState().selection).toEqual([4, 5]);
  });

  it("leaves the store alone when nothing changed (no echo between windows)", () => {
    useFleet.setState({ vehicles: [v(1)], selection: [1], follow: 1, fitAll: false });
    const before = useFleet.getState().selection;
    applyPick({ selection: [1], follow: 1, fitAll: false });
    expect(useFleet.getState().selection).toBe(before);
    expect(samePick({ selection: [1, 2], follow: null, fitAll: true }, { selection: [2, 1], follow: null, fitAll: true })).toBe(false);
  });
});
