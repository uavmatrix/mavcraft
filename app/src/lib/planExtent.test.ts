import { expect, it } from "vitest";
import type { MissionItem } from "./core";
import type { FenceZone } from "./geofence";
import { CMD } from "./mission";
import { planExtent } from "./planExtent";

const item = (command: number, x: number, y: number, frame = 3): MissionItem => ({ seq: 0, frame, command, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z: 20 });
const home = item(CMD.NAV_WAYPOINT, -35.36, 149.16, 0);
const polygon: FenceZone = { kind: "polygon", inclusion: true, radius: 0, points: [{ lat: 50, lon: 5 }, { lat: 52, lon: 5 }, { lat: 52, lon: 8 }] };

it("is the plan's waypoints, without home, rows with no place or the fence around them", () => {
  const plan = [home, item(CMD.NAV_TAKEOFF, 0, 0), item(CMD.NAV_WAYPOINT, 59.9, 10.7), item(CMD.NAV_WAYPOINT, 59.8, 10.9), item(203, 1, 0, 2), item(CMD.NAV_RETURN_TO_LAUNCH, 0, 0)];
  expect(planExtent(plan, [polygon], [])).toEqual([[59.8, 10.7], [59.9, 10.9]]);
});

it("is the fence and rally points when there are no waypoints", () => {
  expect(planExtent([home], [polygon], [{ lat: 49, lon: 6 }])).toEqual([[49, 5], [52, 8]]);
  const [sw, ne] = planExtent([], [{ kind: "circle", inclusion: true, radius: 1000, points: [{ lat: 60, lon: 10 }] }], []);
  expect(ne[0] - sw[0]).toBeCloseTo(2000 / 111_195, 4);
  expect(ne[1] - sw[1]).toBeCloseTo(2000 / 111_195 / 0.5, 3);
});

it("stays small across the 180th meridian", () => {
  const [sw, ne] = planExtent([home, item(CMD.NAV_WAYPOINT, -17, 179.99), item(CMD.NAV_WAYPOINT, -16.9, -179.98), item(CMD.NAV_WAYPOINT, -16.8, 179.95)], [], []);
  expect(sw).toEqual([-17, 179.95]);
  expect(ne[0]).toBe(-16.8);
  expect(ne[1]).toBeCloseTo(180.02, 9);
});

it("is nothing for a plan with no place in it, or a circle around a home not known yet", () => {
  expect(planExtent([home], [], [])).toEqual([]);
  expect(planExtent([], [{ kind: "circle", inclusion: true, radius: 100, points: [], home: true }], [])).toEqual([]);
});
