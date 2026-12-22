// The speed to a waypoint, as one number per waypoint: in the mission it is a
// "change speed" row before it, which holds until the next one.
import type { MissionItem } from "./core";
import { insertRow } from "./missionEdit";
import { CMD, isRoutePoint } from "./mission";

/** The speed on the way to row `i`: the last change before it, else the plan's cruise speed. */
export function speedOn(items: MissionItem[], i: number, cruise: number): number {
  for (let k = i - 1; k > 0; k--) if (items[k].command === CMD.DO_CHANGE_SPEED && items[k].param2 > 0) return items[k].param2;
  return cruise;
}

/** Fly to row `i`, and on from there, at `v` m/s. `row`: where row `i` is afterwards. `type` 0 is airspeed, 1 ground speed. */
export function withSpeedOn(items: MissionItem[], i: number, v: number, type: 0 | 1): { items: MissionItem[]; row: number } {
  // A change since the waypoint before is this leg's own.
  for (let k = i - 1; k > 0 && !isRoutePoint(items[k]); k--) if (items[k].command === CMD.DO_CHANGE_SPEED) return { items: items.map((x, j) => (j === k ? { ...x, param2: v } : x)), row: i };
  const row: MissionItem = { seq: i, frame: 2, command: CMD.DO_CHANGE_SPEED, param1: type, param2: v, param3: -1, param4: 0, x: 0, y: 0, z: 0 };
  return { items: insertRow(items, i, row), row: i + 1 };
}
