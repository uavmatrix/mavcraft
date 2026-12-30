import type { MissionItem } from "./core";
import { bearingDeg, distanceM } from "./geo";
import { commandDef, defaultFrameFor } from "./missionCommands";

export const CMD = {
  NAV_WAYPOINT: 16,
  NAV_LOITER_TIME: 19,
  NAV_RETURN_TO_LAUNCH: 20,
  NAV_LAND: 21,
  NAV_TAKEOFF: 22,
  DO_JUMP: 177,
  DO_CHANGE_SPEED: 178,
} as const;

export const FRAME_GLOBAL = 0;
export const FRAME_MISSION = 2;
export const FRAME_RELATIVE = 3;
const FRAME_RELATIVE_INT = 6;

/** True for items drawn on the map (they have a position). */
export function isNavWithPosition(it: MissionItem) {
  const def = commandDef(it.command);
  const pos = def ? def.pos : it.command < 80 && it.command !== CMD.NAV_RETURN_TO_LAUNCH;
  return pos && it.frame !== FRAME_MISSION && (it.x !== 0 || it.y !== 0);
}

/** A place the vehicle flies to (a NAV command with a position), not a camera or ROI target. */
export function isRoutePoint(it: MissionItem) {
  return it.command >= 16 && it.command <= 95 && isNavWithPosition(it);
}

/**
 * A ground or surface vehicle that ignores waypoint altitude: ArduPilot (and PX4)
 * Rover and boats drive every waypoint at the height of the ground or water, so
 * the planner gives no height, gradient or climb time. A Sub is not one: its
 * altitude is depth.
 */
export function ignoresAltitude(firmware: string | null | undefined, vehicleClass: string | null | undefined): boolean {
  return (firmware === "ardupilot" || firmware === "px4") && (vehicleClass === "rover" || vehicleClass === "boat");
}

/**
 * A submarine dives under the water, and the ground heights there are the
 * water's surface: its route is never checked against them. Its rows keep
 * their altitudes, which are depths.
 */
export function divesUnder(firmware: string | null | undefined, vehicleClass: string | null | undefined): boolean {
  return firmware === "ardupilot" && vehicleClass === "sub";
}

/** The altitude new waypoints get: the planner's default, 0 on a vehicle that ignores it. A submarine has a default of its own, 0 or lower: a depth would send the next aircraft into the ground. */
export function newWaypointAlt(set: { defaultWpAlt: number; subWpAlt: number }, firmware: string | null | undefined, vehicleClass: string | null | undefined): number {
  return ignoresAltitude(firmware, vehicleClass) ? 0 : divesUnder(firmware, vehicleClass) ? Math.min(0, set.subWpAlt) : set.defaultWpAlt;
}

/** The setting that changes newWaypointAlt to `alt` for this vehicle. */
export function setNewWaypointAlt(alt: number, firmware: string | null | undefined, vehicleClass: string | null | undefined): { defaultWpAlt: number } | { subWpAlt: number } {
  return divesUnder(firmware, vehicleClass) ? { subWpAlt: Math.min(0, alt) } : { defaultWpAlt: alt };
}

/** Heights counted from home. */
const aboveHome = (it: MissionItem) => it.frame === FRAME_RELATIVE || it.frame === FRAME_RELATIVE_INT;

/**
 * The points a submarine leaves out, going on with the next (ArduSub's
 * start_command): over home ("Alt above home must be negative"; 0 is fine),
 * under the bottom ("Alt above terrain must be positive") and any height
 * above sea level ("Bad alt frame").
 */
export function skippedBySub(items: MissionItem[], firmware: string | null | undefined, vehicleClass: string | null | undefined): number[] {
  if (!divesUnder(firmware, vehicleClass)) return [];
  const skips = (it: MissionItem) => (aboveHome(it) ? it.z > 0 : it.frame === 10 || it.frame === 11 ? it.z < 0 : true);
  return items.flatMap((it, i) => (i > 0 && isRoutePoint(it) && skips(it) ? [i] : []));
}

/** A new waypoint as the vehicle will fly it: at 0 on a rover or boat, whatever height the row before it has, and no higher than 0 on a submarine. */
export function surfaceAlt(wp: MissionItem, firmware: string | null | undefined, vehicleClass: string | null | undefined): MissionItem {
  if (divesUnder(firmware, vehicleClass) && aboveHome(wp) && wp.z > 0) return { ...wp, z: 0 };
  return ignoresAltitude(firmware, vehicleClass) ? { ...wp, z: 0 } : wp;
}

/** True if the command uses the altitude column. */
export function usesAlt(it: MissionItem) {
  const def = commandDef(it.command);
  return def ? def.pos || !!def.alt : it.frame !== FRAME_MISSION;
}

/** A home to set and camera targets (80 is the oldest kind): their height is the place's own, not one to fly at. */
export const PLACE_HEIGHT = new Set<number>([80, 179, 195, 201]);

/**
 * The rows of `sel` that one height for all of them is for: those flown at it.
 * A landing's height is the ground's (a plane flares there) and a camera
 * target's is its own, so they keep theirs unless nothing else is picked.
 * INAV flies to a landing at its height.
 */
export function bulkHeightRows(items: MissionItem[], sel: number[], firmware?: string | null): number[] {
  const all = sel.filter((i) => i > 0 && items[i] && usesAlt(items[i]));
  const flown = all.filter((i) => !PLACE_HEIGHT.has(items[i].command) && (firmware === "inav" || !isLanding(items[i])));
  return flown.length ? flown : all;
}

/** What the rows of a bulk edit have now: the height of the first that takes one, and their
 *  command when they all share it. The home row (0) is never edited, so it doesn't count. */
export function bulkValues(items: MissionItem[], sel: number[], firmware?: string | null): { alt: number | null; command: number | null } {
  const rows = sel.filter((i) => i > 0 && items[i]).map((i) => items[i]);
  const same = rows.length > 0 && rows.every((r) => r.command === rows[0].command);
  const high = bulkHeightRows(items, sel, firmware)[0];
  return { alt: high === undefined ? null : items[high].z, command: same ? rows[0].command : null };
}

/** Loiter radius of a mission row, m, as the maps draw it (0: not a loiter, or no radius set). */
export function loiterRadius(it: MissionItem): number {
  if (it.command === 31) return Math.abs(it.param2); // LOITER_TO_ALT
  if (it.command === 17 || it.command === 18 || it.command === 19) return Math.abs(it.param3); // LOITER_UNLIM, _TURNS, _TIME
  return 0;
}

export function newWaypoint(seq: number, lat: number, lon: number, alt: number, frame = FRAME_RELATIVE): MissionItem {
  return { seq, frame, command: CMD.NAV_WAYPOINT, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: lat, y: lon, z: alt };
}

export function renumber(items: MissionItem[]): MissionItem[] {
  return items.map((it, i) => ({ ...it, seq: i }));
}

/** Change an item's command: set its param defaults and fix up frame and position. */
export function withCommand(it: MissionItem, command: number, fallbackPos?: { lat: number; lon: number }, firmware?: string | null): MissionItem {
  const def = commandDef(command, firmware) ?? commandDef(command);
  const next: MissionItem = { ...it, command, param1: 0, param2: 0, param3: 0, param4: 0 };
  if (def) {
    def.params.forEach((p, i) => {
      if (p?.def !== undefined) (next as unknown as Record<string, number>)[`param${i + 1}`] = p.def;
    });
  }
  const hasPos = def ? def.pos : true;
  const hasAlt = def ? def.pos || !!def.alt : true;
  if (!hasPos && !hasAlt) return { ...next, frame: FRAME_MISSION, x: def?.p5?.def ?? 0, y: 0, z: 0 };
  if (next.frame === FRAME_MISSION) next.frame = FRAME_RELATIVE;
  // A landing's height is where the ground is, not a height to fly at: a plane flares and cuts
  // the motor that far up. On the ground at home's level, like the landing tool. INAV flies to it first.
  if (isLanding(next) && !isLanding(it) && firmware !== "inav") {
    next.z = 0;
    if (!RELATIVE_FRAMES.includes(next.frame)) next.frame = FRAME_RELATIVE;
  }
  // A frame this vehicle can't use (terrain on INAV) becomes relative to home.
  if (firmware) next.frame = defaultFrameFor(next.frame, firmware);
  if (!hasPos) return { ...next, x: 0, y: 0 };
  // Of a command without a place they are other parameters, like the shutter.
  const old = commandDef(it.command, firmware) ?? commandDef(it.command);
  if (old && !old.pos && !old.alt) next.x = next.y = 0;
  if (next.x === 0 && next.y === 0 && fallbackPos) {
    next.x = fallbackPos.lat;
    next.y = fallbackPos.lon;
  }
  return next;
}

/** Row `i` turned into another command. A landing's height is the ground's, so one turned into a
 *  place to fly to gets the height of the row before it (in that row's frame), else `alt`. */
export function changeCommand(items: MissionItem[], i: number, command: number, alt: number, fallbackPos?: { lat: number; lon: number }, firmware?: string | null): MissionItem {
  const it = items[i];
  const next = withCommand(it, command, fallbackPos, firmware);
  if (!isLanding(it) || isLanding(next) || !usesAlt(next) || firmware === "inav") return next;
  const like = heightRow(items, i - 1);
  return like === null ? { ...next, z: alt } : { ...next, z: items[like].z, frame: items[like].frame };
}

/** Total horizontal path length in metres, home first. A camera target (ROI) is not flown to. */
export function pathLength(items: MissionItem[], dist: (a: number, b: number, c: number, d: number) => number = distanceM) {
  let total = 0;
  let prev: MissionItem | null = null;
  for (const it of items) {
    if (!isRoutePoint(it)) continue;
    if (prev) total += dist(prev.x, prev.y, it.x, it.y);
    prev = it;
  }
  return total;
}

export interface Leg {
  /** Horizontal distance from the previous place on the route, metres. Null on a row that is not flown to (a camera target, a servo). */
  dist: number | null;
  /** Climb over distance, percent. */
  grad: number | null;
  /** Bearing from the previous place on the route, degrees. */
  az: number | null;
  /** Seconds from the start of the mission when this item is reached. */
  eta: number | null;
}

/** Frames whose height is above home (or the ground there), not above sea level. */
const RELATIVE_FRAMES = [3, 6, 10, 11];

/**
 * Height above home of a row, in metres. Sea-level heights (frame 0 or 5)
 * need the home's sea-level height; without it they are taken as they are.
 */
export function heightAboveHome(it: MissionItem, homeAlt?: number) {
  if (RELATIVE_FRAMES.includes(it.frame)) return it.z;
  return homeAlt !== undefined && (it.frame === 0 || it.frame === 5) ? it.z - homeAlt : it.z;
}

/** Lands at its position: NAV_LAND and NAV_VTOL_LAND. */
export function isLanding(it: MissionItem) {
  return it.command === CMD.NAV_LAND || it.command === 85;
}

/**
 * NAV_PAYLOAD_PLACE: its altitude is not used. ArduCopter flies to the spot at
 * the height it already has, goes down to put the package on the ground, and
 * climbs back to that height.
 */
export function keepsHeight(it: MissionItem) {
  return it.command === 94;
}

/**
 * What a DO_CHANGE_SPEED row sets, null for any other row and for one that
 * leaves the speed alone. Its param1 says which: 0 airspeed and 1 ground speed
 * are the cruise speed, 2 the climb rate and 3 the descent rate.
 */
export function speedChange(it: MissionItem): { sets: "cruise" | "up" | "down"; v: number } | null {
  if (it.command !== CMD.DO_CHANGE_SPEED || !(it.param2 > 0)) return null;
  const type = Math.round(it.param1);
  return { sets: type === 2 ? "up" : type === 3 ? "down" : "cruise", v: it.param2 };
}

/**
 * Per-row distance, gradient, bearing and ETA, like a ground station's waypoint
 * grid. `speed` is the cruise speed in m/s and `rates` the climb and descent
 * rates in m/s (the vehicle's, when known); DO_CHANGE_SPEED rows change them.
 * `surface`: a vehicle that ignores altitude (ignoresAltitude): no gradient and
 * no climb or descent time.
 */
export function legs(items: MissionItem[], speed: number, rates: { up: number; down: number } = { up: 2.5, down: 2.5 }, surface = false): Leg[] {
  let { up, down } = rates;
  const vz = (dz: number) => (surface ? 0 : dz >= 0 ? dz / up : -dz / down);
  let prev: MissionItem | null = null;
  let prevAlt = 0;
  // Rows in different frames compare by their height above home: a sea-level
  // row needs home's sea-level height (row 0, once it has a spot).
  const home = items[0];
  const homeAlt = home && (home.x !== 0 || home.y !== 0) ? home.z : undefined;
  const h = (it: MissionItem) => heightAboveHome(it, homeAlt);
  let t = 0;
  let v = speed > 0 ? speed : 5;
  return items.map((it, i) => {
    const alt = keepsHeight(it) ? prevAlt : h(it);
    const out: Leg = { dist: null, grad: null, az: null, eta: null };
    if (i === 0) {
      if (isRoutePoint(it)) prev = it;
      return out;
    }
    const set = speedChange(it);
    if (set?.sets === "up") up = set.v;
    else if (set?.sets === "down") down = set.v;
    else if (set) v = set.v;
    const def = commandDef(it.command);
    if (it.command === CMD.NAV_TAKEOFF || it.command === 84 /* NAV_VTOL_TAKEOFF */) {
      t += vz(h(it) - prevAlt);
      prevAlt = h(it);
    }
    if (isRoutePoint(it)) {
      if (prev) {
        const d = distanceM(prev.x, prev.y, it.x, it.y);
        out.dist = d;
        out.az = d > 0.5 ? bearingDeg(prev.x, prev.y, it.x, it.y) : null;
        out.grad = d > 0.5 && !surface ? ((alt - prevAlt) / d) * 100 : null;
        t += Math.max(d / v, vz(alt - prevAlt));
      }
      prev = it;
      prevAlt = alt;
    }
    out.eta = t;
    if (def?.holdS) t += Math.max(0, def.holdS([it.param1, it.param2, it.param3, it.param4]));
    return out;
  });
}

/** A leg flown by a DO_JUMP: from the last place before the jump straight to the first one at or after its target.
 *  A take-off there is no place: in the air the vehicle climbs where it is, then flies on. */
export interface JumpLeg {
  /** The jump's row. */
  row: number;
  /** Rows it goes from (0: home) and to. */
  from: number;
  to: number;
}

/**
 * The legs jumps add to a route. `seqs`: the rows the route has a place for, in order.
 * Left out: a jump that never runs (no repeats, after a Return), and one that leads
 * where the route goes next anyway.
 */
export function jumpLegs(items: MissionItem[], seqs: number[]): JumpLeg[] {
  const out: JumpLeg[] = [];
  for (let row = 1; row < items.length; row++) {
    const it = items[row];
    // The vehicle goes no further than a Return.
    if (it.command === CMD.NAV_RETURN_TO_LAUNCH) break;
    const target = Math.round(it.param1);
    if (it.command !== CMD.DO_JUMP || Math.round(it.param2) === 0 || !(target >= 1 && target < items.length)) continue;
    const from = seqs.filter((s) => s < row).at(-1);
    const to = seqs.find((s) => s >= target && !TAKEOFF_CMDS.has(items[s].command));
    if (from === undefined || to === undefined || from === to || to === seqs.find((s) => s > row)) continue;
    if (!out.some((l) => l.from === from && l.to === to)) out.push({ row, from, to });
  }
  return out;
}

/**
 * The flight home a Return row adds to a route: from the last place before the
 * row. `seqs` as for jumpLegs. None when nothing is flown before the Return, or
 * the vehicle is on the ground by then (a landing ends the flight).
 */
export function returnLeg(items: MissionItem[], seqs: number[]): { row: number; from: number } | null {
  const row = items.findIndex((it, i) => i > 0 && it.command === CMD.NAV_RETURN_TO_LAUNCH);
  if (row < 0 || items.slice(1, row).some(isLanding)) return null;
  const from = seqs.filter((s) => s < row).at(-1);
  return from === undefined || from === 0 ? null : { row, from };
}

/** Move rows `from` (indexes, home excluded) so they land before row `to`. DO_JUMP targets follow their rows. */
export function moveRows(items: MissionItem[], from: number[], to: number): MissionItem[] {
  const set = new Set(from.filter((i) => i > 0 && i < items.length));
  const idx = items.map((_, i) => i);
  const moving = idx.filter((i) => set.has(i));
  const rest = idx.filter((i) => !set.has(i));
  const before = idx.slice(0, to).filter((i) => !set.has(i)).length;
  const at = Math.max(1, before);
  const order = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
  const newIndex = new Map(order.map((old, i) => [old, i]));
  return renumber(
    order.map((old) => {
      const it = items[old];
      if (it.command !== CMD.DO_JUMP) return it;
      const target = newIndex.get(it.param1);
      return target === undefined ? it : { ...it, param1: target };
    }),
  );
}

/**
 * Replace `remove` rows at `at` with `rows` (home, row 0, stays). DO_JUMP
 * targets in the rest of the plan follow the rows they point at; one that
 * pointed into the replaced rows keeps its place among the new ones, or goes to
 * the row that took their place. Jumps in `rows` are left as given.
 *
 * When `rows` are the old rows with others added between them, `kept[i]` says
 * where old row `i` is in `rows`: jumps then stay on that very row, also the
 * ones in `rows` themselves.
 */
export function spliceRows(items: MissionItem[], at: number, remove: number, rows: MissionItem[], kept?: number[]): MissionItem[] {
  const start = Math.max(1, Math.min(at, items.length));
  const end = Math.min(items.length, start + Math.max(0, remove));
  const total = items.length - (end - start) + rows.length;
  const moved = (t: number) => {
    if (t < start) return t;
    if (t >= end) return t - (end - start) + rows.length;
    if (kept?.[t - start] !== undefined) return start + kept[t - start];
    const to = rows.length ? start + Math.min(t - start, rows.length - 1) : start;
    return Math.min(to, total - 1);
  };
  const follow = (it: MissionItem) => {
    if (it.command !== CMD.DO_JUMP) return it;
    const t = Math.round(it.param1);
    // A target outside the plan points at nothing: left alone.
    if (t < 1 || t >= items.length) return it;
    const to = moved(t);
    return to === it.param1 ? it : { ...it, param1: to };
  };
  return renumber([...items.slice(0, start).map(follow), ...(kept ? rows.map(follow) : rows), ...items.slice(end).map(follow)]);
}

/** Where rows `from` end up after `moveRows(items, from, to)`, or null when nothing would change. */
export function movedTo(count: number, from: number[], to: number): number[] | null {
  const sorted = [...new Set(from.filter((i) => i > 0 && i < count))].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const before = Array.from({ length: Math.min(to, count) }, (_, i) => i).filter((i) => !sorted.includes(i)).length;
  const at = Math.max(1, before);
  const next = sorted.map((_, k) => at + k);
  return next.every((v, k) => v === sorted[k]) ? null : next;
}

/**
 * A waypoint left at 0°, 0°: it has no position yet. ArduPilot flies it as "where the
 * vehicle is now", which is almost never what was meant. (Land and loiter at 0°, 0°
 * mean "here" on purpose, so they are not flagged.)
 */
export function missingPosition(it: MissionItem) {
  return (it.command === CMD.NAV_WAYPOINT || it.command === 82) && it.frame !== FRAME_MISSION && it.x === 0 && it.y === 0;
}

/** Landings and package drops: their height is on the ground, not one to fly on at. */
const DOWN = new Set<number>([CMD.NAV_LAND, 85, 94]);

/** The row a waypoint put in after row `i` takes its height and frame from: the last place
 *  flown at height before it. Null when only home (above sea level) or landings come before. */
export function heightRow(items: MissionItem[], i: number): number | null {
  for (let k = Math.min(i, items.length - 1); k > 0; k--) if (isRoutePoint(items[k]) && !DOWN.has(items[k].command)) return k;
  return null;
}

/** A waypoint after row `i`, halfway to the next place on the route (or nudged north-east),
 *  at the height of the row before it (in that row's frame), else at `alt` in `frame`. */
export function waypointAfter(items: MissionItem[], i: number, alt: number, frame: number, fallback?: { lat: number; lon: number }): MissionItem {
  const pos = (from: number, step: number) => {
    for (let k = from; k >= 0 && k < items.length; k += step) if (isRoutePoint(items[k])) return items[k];
    return null;
  };
  const a = pos(i, -1);
  const b = pos(i + 1, 1);
  let lat = 0;
  let lon = 0;
  if (a && b) {
    lat = (a.x + b.x) / 2;
    lon = (a.y + b.y) / 2;
  } else if (a) {
    lat = a.x + 0.0005;
    lon = a.y + 0.0005;
  } else if (b) {
    lat = b.x - 0.0005;
    lon = b.y - 0.0005;
  } else if (fallback) {
    lat = fallback.lat;
    lon = fallback.lon;
  }
  const like = heightRow(items, i);
  return like === null ? newWaypoint(i + 1, lat, lon, alt, frame) : newWaypoint(i + 1, lat, lon, items[like].z, items[like].frame);
}

export function fmtDuration(s: number | null): string {
  if (s === null || !isFinite(s)) return "";
  // Round first: 59.6 s is 1:00, not 0:60.
  const r = Math.round(s);
  const m = Math.floor(r / 60);
  const ss = r % 60;
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(ss).padStart(2, "0")}` : `${m}:${String(ss).padStart(2, "0")}`;
}

const TAKEOFF_CMDS = new Set([CMD.NAV_TAKEOFF, 84 /* NAV_VTOL_TAKEOFF */]);
const LANDING_CMDS = new Set([CMD.NAV_LAND, 85 /* NAV_VTOL_LAND */, 189 /* DO_LAND_START */]);

/**
 * What PX4 will want added before it starts this mission, from its MIS_TKO_LAND_REQ
 * (fixed-wing airframes require a landing by default). Without it PX4 only says
 * "Switching to Mission is currently not available".
 */
export function px4MissionNeeds(req: number | undefined, items: MissionItem[]): "takeoff" | "landing" | "both" | null {
  if (!req || !items.slice(1).some(isNavWithPosition)) return null;
  const takeoff = items.some((it) => TAKEOFF_CMDS.has(it.command));
  const landing = items.some((it) => LANDING_CMDS.has(it.command));
  const need = (t: boolean, l: boolean) => (t && l ? "both" : t ? "takeoff" : l ? "landing" : null);
  switch (req) {
    case 1:
      return need(!takeoff, false);
    case 2:
      return need(false, !landing);
    case 3:
      return need(!takeoff, !landing);
    case 4:
    case 5:
      return takeoff === landing ? null : need(!takeoff, !landing);
    default:
      return null;
  }
}

/**
 * An ArduPilot (or not yet known) aircraft's mission that starts with no
 * takeoff: ArduCopter refuses to start it from the ground ("Auto: Missing
 * Takeoff Cmd") and ArduPlane would try to fly the first waypoint off the
 * runway. Ground and water vehicles need none; other firmware is left
 * alone (PX4 has its own rule, px4MissionNeeds).
 */
export function missingTakeoff(items: MissionItem[], firmware: string | null | undefined, vehicleClass: string | null | undefined): boolean {
  // ArduPilot's rule only: INAV can't fly NAV_TAKEOFF at all, PX4 has px4MissionNeeds.
  if ((firmware && firmware !== "ardupilot") || vehicleClass === "rover" || vehicleClass === "boat" || vehicleClass === "sub") return false;
  const nav = items.slice(1).filter((it) => it.command >= 16 && it.command <= 95 && it.command !== CMD.NAV_RETURN_TO_LAUNCH);
  if (!nav.some(isNavWithPosition)) return false;
  return !TAKEOFF_CMDS.has(nav[0].command);
}

/** The plan with a Takeoff (VTOL takeoff on a QuadPlane) as its first item, to the first waypoint's height (at least 10 m). */
export function withTakeoff(items: MissionItem[], firmware?: string | null, vtol = false): MissionItem[] {
  const cmd = vtol ? 84 /* NAV_VTOL_TAKEOFF */ : CMD.NAV_TAKEOFF;
  const first = items.slice(1).find(isNavWithPosition);
  const alt = Math.max(10, first && first.frame === FRAME_RELATIVE ? first.z : 10);
  const base: MissionItem = { seq: 1, frame: FRAME_RELATIVE, command: cmd, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: alt };
  const takeoff = { ...withCommand(base, cmd, undefined, firmware), x: 0, y: 0, z: alt };
  // Every row after home moves down one: DO_JUMP targets move with them.
  const rows = items.slice(1).map((it) => (it.command === CMD.DO_JUMP && it.param1 >= 1 ? { ...it, param1: it.param1 + 1 } : it));
  return renumber([items[0], takeoff, ...rows]);
}
