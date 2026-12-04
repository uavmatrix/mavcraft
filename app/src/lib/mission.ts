import type { MissionItem } from "./core";

export const CMD = {
  NAV_WAYPOINT: 16,
  NAV_LOITER_TIME: 19,
  NAV_RETURN_TO_LAUNCH: 20,
  NAV_LAND: 21,
  NAV_TAKEOFF: 22,
  DO_CHANGE_SPEED: 178,
} as const;

/** Commands the MVP editor offers, with their translation keys. */
export const EDITOR_COMMANDS = [
  { id: CMD.NAV_WAYPOINT, key: "plan.cmd.waypoint" },
  { id: CMD.NAV_TAKEOFF, key: "plan.cmd.takeoff" },
  { id: CMD.NAV_LOITER_TIME, key: "plan.cmd.loiterTime" },
  { id: CMD.NAV_LAND, key: "plan.cmd.land" },
  { id: CMD.NAV_RETURN_TO_LAUNCH, key: "plan.cmd.rtl" },
  { id: CMD.DO_CHANGE_SPEED, key: "plan.cmd.speed" },
];

export const FRAME_GLOBAL = 0;
export const FRAME_MISSION = 2;
export const FRAME_RELATIVE = 3;

export function isNavWithPosition(it: MissionItem) {
  return it.frame !== FRAME_MISSION && (it.x !== 0 || it.y !== 0) && it.command !== CMD.NAV_RETURN_TO_LAUNCH && it.command < 80;
}

export function newWaypoint(seq: number, lat: number, lon: number, alt: number): MissionItem {
  return { seq, frame: FRAME_RELATIVE, command: CMD.NAV_WAYPOINT, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: lat, y: lon, z: alt };
}

export function renumber(items: MissionItem[]): MissionItem[] {
  return items.map((it, i) => ({ ...it, seq: i }));
}

/** Change an item's command, fixing up frame and position the way the autopilot expects. */
export function withCommand(it: MissionItem, command: number): MissionItem {
  const next = { ...it, command };
  if (command === CMD.NAV_RETURN_TO_LAUNCH || command === CMD.DO_CHANGE_SPEED) {
    return { ...next, frame: FRAME_MISSION, x: 0, y: 0, z: 0, param2: command === CMD.DO_CHANGE_SPEED ? next.param2 || 5 : 0, param1: command === CMD.DO_CHANGE_SPEED ? 1 : 0 };
  }
  if (next.frame === FRAME_MISSION) next.frame = FRAME_RELATIVE;
  if (command === CMD.NAV_LOITER_TIME && !next.param1) next.param1 = 10;
  return next;
}

/** Total horizontal path length in metres, home first. */
export function pathLength(items: MissionItem[], dist: (a: number, b: number, c: number, d: number) => number) {
  let total = 0;
  let prev: MissionItem | null = null;
  for (const it of items) {
    if (!isNavWithPosition(it)) continue;
    if (prev) total += dist(prev.x, prev.y, it.x, it.y);
    prev = it;
  }
  return total;
}
