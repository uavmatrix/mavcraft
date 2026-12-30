// The speed to a waypoint, as one number per waypoint: in the mission it is a
// "change speed" row before it, which holds until the next one.
import type { MissionItem } from "./core";
import { insertRow } from "./missionEdit";
import { CMD, isRoutePoint } from "./mission";

/** A row that sets the speed forward: airspeed (0) or ground speed (1). 2 and 3 are the climb and descent rates. */
const setsSpeed = (x: MissionItem) => x.command === CMD.DO_CHANGE_SPEED && (x.param1 === 0 || x.param1 === 1);
/** param2: back to the vehicle's own speed. */
const DEFAULT_SPEED = -2;

/** The speed the mission sets on the way to row `i`: the last change before it. Null: the vehicle flies its own. */
export function speedOn(items: MissionItem[], i: number): number | null {
  for (let k = i - 1; k > 0; k--) {
    if (!setsSpeed(items[k])) continue;
    if (items[k].param2 === DEFAULT_SPEED) return null;
    if (items[k].param2 > 0) return items[k].param2;
  }
  return null;
}

/** Fly to row `i`, and on from there, at `v` m/s. `row`: where row `i` is afterwards. `type` 0 is airspeed, 1 ground speed. */
export function withSpeedOn(items: MissionItem[], i: number, v: number, type: 0 | 1): { items: MissionItem[]; row: number } {
  // A change since the waypoint before is this leg's own, if it is of the same kind.
  for (let k = i - 1; k > 0 && !isRoutePoint(items[k]); k--) {
    if (!setsSpeed(items[k])) continue;
    if (items[k].param1 !== type) break;
    return { items: items.map((x, j) => (j === k ? { ...x, param2: v } : x)), row: i };
  }
  const row: MissionItem = { seq: i, frame: 2, command: CMD.DO_CHANGE_SPEED, param1: type, param2: v, param3: -1, param4: 0, x: 0, y: 0, z: 0 };
  return { items: insertRow(items, i, row), row: i + 1 };
}
