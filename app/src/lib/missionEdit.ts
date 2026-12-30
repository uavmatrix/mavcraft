// Changes to one mission item from a map's right-click menu (2D, 3D, Fly,
// Plan and the map's own window). Pure helpers first, then the store actions
// the menu calls. DO_JUMP targets follow the rows they point at. The actions
// run in the main window, which owns the plan: from the map's own window they
// are sent there, and the changed mission comes back (lib/mapWindow.ts).
import type { MissionItem } from "./core";
import { changeCommand, CMD, heightRow, isRoutePoint, moveRows, newWaypoint, newWaypointAlt, renumber, surfaceAlt, usesAlt, waypointAfter, withCommand } from "./mission";
import { commandDef, defaultFrameFor } from "./missionCommands";
import { appendWaypoint } from "./planClick";
import { mainOnly } from "./popout";
import { verifyHeight, withPlannerDefaults } from "./planner";
import { live, useApp } from "./store";
import { blockAt, deliveryBlocks, gapOutsideBlocks, nudgeTarget, withWholeBlocks } from "./delivery";

/** Remove `rows` (home, row 0, stays). A DO_JUMP to a removed row goes to the row that took its place. */
export function removeRows(items: MissionItem[], rows: number[]): MissionItem[] {
  const gone = new Set(rows.filter((i) => i > 0 && i < items.length));
  if (!gone.size) return items;
  // New index of each old row; a removed row maps to the next row kept.
  const newIndex: number[] = [];
  let n = 0;
  for (let i = 0; i < items.length; i++) {
    newIndex[i] = n;
    if (!gone.has(i)) n++;
  }
  const kept = items.filter((_, i) => !gone.has(i));
  return renumber(
    kept.map((it) => {
      if (it.command !== CMD.DO_JUMP) return it;
      const t = Math.round(it.param1);
      if (t < 0 || t >= items.length) return it;
      return { ...it, param1: Math.min(newIndex[t], kept.length - 1) };
    }),
  );
}

/** Put `item` in at row `at` (1 or more). DO_JUMP targets at or after it move down by one. */
export function insertRow(items: MissionItem[], at: number, item: MissionItem): MissionItem[] {
  const i = Math.max(1, Math.min(at, items.length));
  const shifted = items.map((it) => (it.command === CMD.DO_JUMP && Math.round(it.param1) >= i ? { ...it, param1: Math.round(it.param1) + 1 } : it));
  return renumber([...shifted.slice(0, i), item, ...shifted.slice(i)]);
}

/** A new waypoint for row `at`: halfway between its neighbours with a position. */
export function waypointAt(items: MissionItem[], at: number, alt: number, frame: number, fallback?: { lat: number; lon: number }): MissionItem {
  return waypointAfter(items, at - 1, alt, frame, fallback);
}

/** Where the route is before row `i` (not a camera target: that is beside it). */
export function prevPos(items: MissionItem[], i: number): { lat: number; lon: number } | undefined {
  for (let k = i - 1; k >= 0; k--) if (isRoutePoint(items[k])) return { lat: items[k].x, lon: items[k].y };
  return undefined;
}

/** Plan › Add › Takeoff: a takeoff as row 1. It has no place (0°, 0°): from where the vehicle stands. */
export function withTakeoffRow(items: MissionItem[]): MissionItem[] {
  const { settings, t } = useApp.getState();
  const row: MissionItem = { ...newWaypoint(1, 0, 0, settings.takeoffAlt, defaultFrameFor(settings.defaultFrame, t?.firmware)), command: CMD.NAV_TAKEOFF };
  return insertRow(items, 1, row);
}

/** Plan › Add › a command: as row `at`, where the item before it is (or `fallback`, the middle of the map), never at 0°, 0°. */
export function withCommandRow(items: MissionItem[], at: number, command: number, fallback?: { lat: number; lon: number }): MissionItem[] {
  const { settings, t } = useApp.getState();
  const wp = newWaypoint(at, 0, 0, newWaypointAlt(settings.defaultWpAlt, t?.firmware, t?.class), defaultFrameFor(settings.defaultFrame, t?.firmware));
  return insertRow(items, at, withCommand(wp, command, prevPos(items, at) ?? fallback, t?.firmware));
}

/** Commands a waypoint can be turned into from the menu, for this firmware. */
export function typeChoices(firmware: string | null | undefined): number[] {
  // Spline waypoints are ArduPilot only.
  const all = [CMD.NAV_WAYPOINT, 82, CMD.NAV_LOITER_TIME, 18, 17, CMD.NAV_LAND];
  // INAV has its own short list of mission commands (no turns or unlimited loiter).
  if (firmware === "inav") return all.filter((c) => commandDef(c, "inav") !== undefined);
  return all.filter((c) => c !== 82 || !firmware || firmware === "ardupilot");
}

// ---------------------------------------------------------------- store actions

function commit(items: MissionItem[], selected: number | null) {
  useApp.getState().set({ mission: renumber(items), missionDirty: true, selectedWp: selected });
}

// A package delivery's rows are one item here too: deleted and moved together, never split
// by an insert, and its heights and commands are changed in its own card.

export const deleteItem = mainOnly("wp.delete", (i: number) => {
  const s = useApp.getState();
  if (i <= 0 || i >= s.mission.length) return;
  commit(removeRows(s.mission, withWholeBlocks([i], deliveryBlocks(s.mission))), null);
});

/** A waypoint before or after row `i`, selected. */
export const insertNear = mainOnly("wp.insert", (i: number, where: "before" | "after") => {
  const s = useApp.getState();
  const items = s.mission;
  if (i <= 0 || i >= items.length) return;
  const blocks = deliveryBlocks(items);
  const blk = blockAt(blocks, i);
  const at = blk ? (where === "before" ? blk.start : blk.start + blk.count) : gapOutsideBlocks(where === "before" ? i : i + 1, blocks);
  const c = live.planCenter;
  const wp = withPlannerDefaults(surfaceAlt(waypointAt(items, at, newWaypointAlt(s.settings.defaultWpAlt, s.t?.firmware, s.t?.class), defaultFrameFor(s.settings.defaultFrame, s.t?.firmware), c ? { lat: c[0], lon: c[1] } : undefined), s.t?.firmware, s.t?.class));
  commit(insertRow(items, at, wp), at);
  void verifyHeight(at, heightRow(items, at - 1));
});

/**
 * A waypoint on the leg into row `to`, at the place the leg's dot was dragged
 * to on a Plan map: between its neighbours in height as well, when both count
 * theirs from the same level.
 */
export const insertOnLeg = mainOnly("wp.leg", (from: number, to: number, lat: number, lon: number) => {
  const s = useApp.getState();
  const items = s.mission;
  if (to <= 0 || to >= items.length || from < 0 || from >= to) return;
  const at = gapOutsideBlocks(to, deliveryBlocks(items));
  const [a, b] = [items[from], items[to]];
  const { firmware, class: cls } = s.t ?? {};
  let wp = { ...waypointAt(items, at, newWaypointAlt(s.settings.defaultWpAlt, firmware, cls), defaultFrameFor(s.settings.defaultFrame, firmware)), x: lat, y: lon };
  const level = from > 0 && a.frame === b.frame && usesAlt(a) && usesAlt(b) && b.command !== CMD.NAV_LAND && b.command !== 85;
  if (level) wp = { ...wp, frame: b.frame, z: Math.round(((a.z + b.z) / 2) * 10) / 10 };
  commit(insertRow(items, at, withPlannerDefaults(surfaceAlt(wp, firmware, cls))), at);
  void verifyHeight(at, heightRow(items, at - 1));
});

/** Move row `i` one place earlier or later (home stays first). */
export const moveItem = mainOnly("wp.move", (i: number, d: -1 | 1) => {
  const items = useApp.getState().mission;
  if (i <= 0 || i >= items.length) return;
  const blocks = deliveryBlocks(items);
  const rows = withWholeBlocks([i], blocks);
  const n = nudgeTarget(rows, d, items.length, blocks);
  if (!n) return;
  commit(moveRows(items, rows, n.to), n.first + (i - rows[0]));
});

/** Altitude in metres, in the item's own frame, stored exactly as given (no terrain check: that is for new items). */
export const setItemAlt = mainOnly("wp.alt", (i: number, z: number) => {
  const items = useApp.getState().mission;
  if (!items[i] || !Number.isFinite(z) || blockAt(deliveryBlocks(items), i)) return;
  commit(
    items.map((it, j) => (j === i ? { ...it, z } : it)),
    i,
  );
});

export const setItemCommand = mainOnly("wp.type", (i: number, command: number) => {
  const s = useApp.getState();
  const it = s.mission[i];
  if (!it || it.command === command || blockAt(deliveryBlocks(s.mission), i)) return;
  const next = changeCommand(s.mission, i, command, newWaypointAlt(s.settings.defaultWpAlt, s.t?.firmware, s.t?.class), undefined, s.t?.firmware);
  // Every choice has a place: the item stays where it is.
  commit(
    s.mission.map((x, j) => (j === i ? { ...next, x: it.x, y: it.y } : x)),
    i,
  );
});

/** "Add waypoint here" from a map menu: always a new last waypoint, whatever the Plan map's clicks are editing. */
export const addWaypointHere = mainOnly("wp.append", (lat: number, lon: number) => appendWaypoint(lat, lon));
