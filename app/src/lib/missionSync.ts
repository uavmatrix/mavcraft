// One flight plan for several vehicles: each gets its own copy, moved
// sideways, stepped in height, or given its own share of the survey lanes,
// and the routes are checked against each other over time before anything
// is sent. Pure functions (tested); the card is FleetMissionPanel.tsx.
import type { FleetVehicle, MissionItem } from "./core";
import { CMD, heightAboveHome, isNavWithPosition, keepsHeight, PLACE_HEIGHT, renumber, speedChange, usesAlt } from "./mission";
import { commandDef } from "./missionCommands";
import { flightOrder, vehicleSpeeds, type SpeedModel } from "./missionStats";
import { paramValue, type Params } from "./paramNames";
import { breachAt, legBreaches, placeZones, type FenceZone } from "./geofence";
import { blockAt, deliveryBlocks } from "./delivery";
import { routeEnd } from "./landing";

export type SyncPattern = "offset" | "split";
/** Which side of the route the copies go: around it, or all to one side. */
export type Spread = "centre" | "right" | "left";

export interface SyncOptions {
  pattern: SyncPattern;
  /** Metres between neighbouring routes, sideways. */
  side: number;
  spread: Spread;
  /** Metres of height between neighbouring vehicles. */
  altStep: number;
  /** Seconds between one vehicle's start and the next one's. */
  gap: number;
  /** Closest the routes may come to each other, metres. */
  minSep: number;
  /** Cruise speed for the timing, m/s. */
  speed: number;
}

export const SYNC_DEFAULTS: SyncOptions = { pattern: "offset", side: 20, spread: "centre", altStep: 5, gap: 5, minSep: 10, speed: 5 };

/** Where a vehicle starts from (its position, else its home). */
export interface Start {
  sysid: number;
  lat: number;
  lon: number;
}

const R = 6371000;
const rad = Math.PI / 180;

/** A flat east/north frame in metres around one point; fine over a few km. */
export function localFrame(lat0: number, lon0: number) {
  const k = Math.cos(lat0 * rad);
  return {
    to: (lat: number, lon: number): [number, number] => [(lon - lon0) * rad * R * k, (lat - lat0) * rad * R],
    from: (x: number, y: number): [number, number] => [lat0 + y / (R * rad), lon0 + x / (R * rad * k)],
  };
}

/**
 * A row the vehicle flies to: a positioned navigation command. Positioned
 * DO commands (look at, set home) are places but not part of the route.
 */
export function isRoutePoint(it: MissionItem) {
  if (!isNavWithPosition(it)) return false;
  const def = commandDef(it.command);
  return def ? def.cat === "nav" : it.command < 80;
}

/** Rows of the route (not home). */
function routeRows(items: MissionItem[]) {
  const out: number[] = [];
  items.forEach((it, i) => i > 0 && isRoutePoint(it) && out.push(i));
  return out;
}

// Kept here too for the modules that import it from missionSync.
export { heightAboveHome };

const norm = (x: number, y: number): [number, number] => {
  const l = Math.hypot(x, y);
  return l > 1e-9 ? [x / l, y / l] : [0, 0];
};

/**
 * Move every positioned row `d` metres to the right of the route (negative:
 * left). At a corner the point moves along the bisector, far enough that both
 * legs stay `d` apart from the original (capped at 3 × d at sharp turns).
 */
export function offsetRoute(items: MissionItem[], d: number): MissionItem[] {
  const rows = routeRows(items);
  if (!rows.length || d === 0) return items.map((it) => ({ ...it }));
  const f = localFrame(items[rows[0]].x, items[rows[0]].y);
  const p = rows.map((i) => f.to(items[i].x, items[i].y));
  const out = items.map((it) => ({ ...it }));
  rows.forEach((row, k) => {
    // Right-hand normal of the legs into and out of this point, from the
    // nearest points that are somewhere else (a hold or a landing can sit
    // on the point before it).
    const same = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.01;
    let ki = k - 1;
    while (ki >= 0 && same(p[ki], p[k])) ki--;
    let ko = k + 1;
    while (ko < p.length && same(p[ko], p[k])) ko++;
    const legIn = ki >= 0 ? norm(p[k][0] - p[ki][0], p[k][1] - p[ki][1]) : null;
    const legOut = ko < p.length ? norm(p[ko][0] - p[k][0], p[ko][1] - p[k][1]) : null;
    const nIn: [number, number] | null = legIn && (legIn[0] || legIn[1]) ? [legIn[1], -legIn[0]] : null;
    const nOut: [number, number] | null = legOut && (legOut[0] || legOut[1]) ? [legOut[1], -legOut[0]] : null;
    let n: [number, number];
    let scale = 1;
    if (nIn && nOut) {
      const b = norm(nIn[0] + nOut[0], nIn[1] + nOut[1]);
      if (b[0] === 0 && b[1] === 0) n = nIn; // turns straight back
      else {
        n = b;
        scale = Math.min(3, 1 / Math.max(1e-6, n[0] * nIn[0] + n[1] * nIn[1]));
      }
    } else n = nIn ?? nOut ?? [1, 0]; // a single point: east
    const [lat, lon] = f.from(p[k][0] + n[0] * d * scale, p[k][1] + n[1] * d * scale);
    out[row].x = lat;
    out[row].y = lon;
  });
  return out;
}

const LAND_CMDS: number[] = [CMD.NAV_LAND, 85];

/**
 * Raise every row that has a height by `dz` metres: not landings, nor camera
 * targets and a home to set, which stay where they are on the ground (a home
 * set higher would lift every height over it once more).
 */
export function raise(items: MissionItem[], dz: number): MissionItem[] {
  if (!dz) return items;
  return items.map((it, i) => (i > 0 && usesAlt(it) && !LAND_CMDS.includes(it.command) && !PLACE_HEIGHT.has(it.command) ? { ...it, z: it.z + dz } : it));
}

/**
 * True when the waypoints are survey lanes: pairs that run side by side, each
 * the other way from the one before. Only then may a share be whole lanes.
 */
export function looksLikeLanes(items: MissionItem[], wps: number[]): boolean {
  if (wps.length < 4 || wps.length % 2) return false;
  const f = localFrame(items[wps[0]].x, items[wps[0]].y);
  const dirs: [number, number][] = [];
  for (let k = 0; k < wps.length; k += 2) {
    const a = f.to(items[wps[k]].x, items[wps[k]].y);
    const b = f.to(items[wps[k + 1]].x, items[wps[k + 1]].y);
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1) return false;
    dirs.push(norm(b[0] - a[0], b[1] - a[1]));
  }
  const sin10 = Math.sin(10 * rad);
  return dirs.every((d, k) => Math.abs(d[0] * dirs[0][1] - d[1] * dirs[0][0]) < sin10 && (k === 0 || d[0] * dirs[k - 1][0] + d[1] * dirs[k - 1][1] < 0));
}

/**
 * Rows that do something once, where they stand: a vehicle whose share comes
 * later must not do it at its start. Letting go of a load or a parachute, a
 * servo or relay (they can hold one), a picture, a wait.
 */
const DEEDS = new Set<number>([112, 113, 114, 181, 182, 183, 184, 189, 203, 208, 211, 42600]);

/** Plain waypoints, the rows a survey's lanes are made of. */
const LANE_CMDS: number[] = [CMD.NAV_WAYPOINT, 82];

/**
 * The rows `idx` of a plan as a mission of their own. A DO_JUMP whose target
 * row is kept points at its new place; one whose target is gone is left out.
 */
function rejump(items: MissionItem[], idx: number[]): MissionItem[] {
  const at = new Map(idx.map((i, k) => [i, k]));
  const keep = idx.filter((i) => items[i].command !== CMD.DO_JUMP || at.has(Math.round(items[i].param1)));
  const pos = new Map(keep.map((i, k) => [i, k]));
  // A kept jump's target row is kept too (only jumps were dropped).
  const target = (t: number) => {
    let j = t;
    while (!pos.has(j) && j < items.length) j++;
    return pos.get(j) ?? 0;
  };
  return keep.map((i, k) => {
    const it = { ...items[i], seq: k };
    if (it.command === CMD.DO_JUMP) it.param1 = target(Math.round(items[i].param1));
    return it;
  });
}

/**
 * Split the waypoints between `n` vehicles: each gets the rows before the
 * first waypoint (takeoff, camera settings), its own run of waypoints with
 * the settings that applied there, and the rows after the last waypoint
 * (return, landing). Runs have about the same length; when the waypoints come
 * in pairs (survey lanes) a run never cuts a lane in two. A landing stays whole,
 * with its approach, for everybody; what is done at one place, such as a
 * delivery, stays whole for one of them.
 */
export function splitRoute(items: MissionItem[], n: number): MissionItem[][] {
  const closing = routeEnd(items);
  const wps = items.map((it, i) => (i > 0 && i < closing && LANE_CMDS.includes(it.command) && isNavWithPosition(it) ? i : -1)).filter((i) => i >= 0);
  // Survey lanes come in pairs: a share is whole lanes, and the short leg
  // between two lanes belongs to nobody. Any other route is shared by legs,
  // so a share ends on the waypoint where the next one starts.
  const lanes = wps.length >= 2 * n && looksLikeLanes(items, wps);
  // Where a share can start: at a lane, or at a waypoint away from the one before.
  const away = (k: number) => {
    const f = localFrame(items[wps[k]].x, items[wps[k]].y);
    return Math.hypot(...f.to(items[wps[k - 1]].x, items[wps[k - 1]].y)) > 0.01;
  };
  const stops = wps.map((_, k) => k).filter((k) => (lanes ? k % 2 === 0 : k === 0 || away(k)));
  const units = lanes ? stops.length : stops.length - 1;
  if (n <= 1 || units < n) {
    // Too few places to share: everybody flies all of it, but only the first delivers.
    const gone = new Set(deliveryBlocks(items).flatMap((b) => Array.from({ length: b.count - (b.delivery.after === "rtl" ? 1 : 0) }, (_, k) => b.start + k)));
    const rest = items.map((_, i) => i).filter((i) => !gone.has(i));
    return Array.from({ length: Math.max(1, n) }, (_, s) => (s === 0 || !gone.size ? items.map((it) => ({ ...it })) : rejump(items, rest)));
  }
  const first = wps[0];
  // A delivery at the last place is part of the route, not of the way home.
  const drop = blockAt(deliveryBlocks(items), wps[wps.length - 1]);
  const last = drop ? drop.start + drop.count - 1 - (drop.delivery.after === "rtl" ? 1 : 0) : wps[wps.length - 1];
  const head = items.slice(0, first);
  const tail = items.slice(last + 1);
  const body = items.slice(first, last + 1);
  // Distance along the waypoints, so each share flies about as far.
  const f = localFrame(items[first].x, items[first].y);
  const along: number[] = [0];
  for (let k = 1; k < wps.length; k++) {
    const a = f.to(items[wps[k - 1]].x, items[wps[k - 1]].y);
    const b = f.to(items[wps[k]].x, items[wps[k]].y);
    along.push(along[k - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const total = along[along.length - 1];
  // Where each share starts, as an index into stops, then into wps.
  const starts = [0];
  for (let s = 1; s < n; s++) {
    const want = (total * s) / n;
    const lo = starts[s - 1] + 1;
    let best = lo;
    for (let k = lo; k <= units - (n - s); k++) if (Math.abs(along[stops[k]] - want) < Math.abs(along[stops[best]] - want)) best = k;
    starts.push(best);
  }
  const cuts = starts.map((k) => stops[k]);
  const out: MissionItem[][] = [];
  for (let s = 0; s < n; s++) {
    const from = wps[cuts[s]] - first;
    // Lanes: up to the next share's first waypoint. Legs: up to and with it.
    let end = s === n - 1 ? body.length : wps[cuts[s + 1]] - first + (lanes ? 0 : 1);
    // Settings rows (camera trigger, speed) that came before this share,
    // the latest of each command, so a share starts as the whole plan would.
    // Each command where it last came, in that order.
    const carried = new Map<number, number>();
    body.slice(0, from).forEach((it, k) => {
      if (isRoutePoint(it) || it.command === CMD.DO_JUMP || DEEDS.has(it.command) || commandDef(it.command)?.cat === "nav") return;
      carried.delete(it.command);
      carried.set(it.command, first + k);
    });
    // Trailing settings rows belong to the next share (they set it up).
    // A jump stays: it repeats what came before it.
    while (s < n - 1 && end > from && !isRoutePoint(body[end - 1]) && body[end - 1].command !== CMD.DO_JUMP) end--;
    // Rows by their place in the whole plan, so jumps can be pointed again.
    const idx = [...head.map((_, k) => k), ...carried.values(), ...Array.from({ length: end - from }, (_, k) => first + from + k), ...tail.map((_, k) => last + 1 + k)];
    out.push(rejump(items, idx));
  }
  return out;
}

/**
 * Order vehicles from left to right across the first leg, so routes to the
 * right go to vehicles that stand on the right and nobody crosses at the start.
 */
export function slotOrder(items: MissionItem[], starts: Start[]): number[] {
  const rows = routeRows(items);
  if (rows.length < 1) return starts.map((s) => s.sysid);
  const a = items[rows[0]];
  const b = rows.length > 1 ? items[rows[1]] : null;
  const f = localFrame(a.x, a.y);
  const dir = b ? norm(...f.to(b.x, b.y)) : ([0, 1] as [number, number]);
  const right: [number, number] = [dir[1], -dir[0]];
  return [...starts]
    .map((s) => {
      const p = f.to(s.lat, s.lon);
      return { s: s.sysid, x: p[0] * right[0] + p[1] * right[1] };
    })
    .sort((m, n) => m.x - n.x || m.s - n.s)
    .map((m) => m.s);
}

/** The mission each vehicle gets, by sysid, in slot order. */
export function buildMissions(items: MissionItem[], starts: Start[], o: SyncOptions, homes: Record<number, { lat: number; lon: number }> = {}): { sysid: number; items: MissionItem[] }[] {
  if (items.length < 2 || !starts.length) return [];
  const order = slotOrder(items, starts);
  const n = order.length;
  const shares = o.pattern === "split" ? splitRoute(items, n) : null;
  return order.map((sysid, i) => {
    let m: MissionItem[];
    if (shares) m = shares[i];
    else {
      // Slots run left to right, so to the left the first slot is furthest out.
      const k = o.spread === "centre" ? i - (n - 1) / 2 : o.spread === "right" ? i : i - (n - 1);
      m = offsetRoute(items, k * o.side);
    }
    m = raise(m, i * o.altStep);
    const home = homes[sysid];
    if (home && m[0]) m = [{ ...m[0], x: home.lat, y: home.lon }, ...m.slice(1)];
    return { sysid, items: renumber(m) };
  });
}

// ------------------------------------------------------------------ timing

/** A point of a flown route: seconds after the first start, position, height above its home. */
export interface TrackPoint {
  t: number;
  lat: number;
  lon: number;
  alt: number;
}

const CLIMB = 2.5;

/** How a vehicle flies a Return row, from its parameters (or its firmware's defaults). */
export interface ReturnModel extends Pick<SpeedModel, "rtlAlt" | "rtlSlope" | "rtlSpeed" | "rtlLoiterS" | "fixedWing"> {
  /** Height it goes to over home and waits at, where that isn't the return height (a PX4 plane). */
  waitAlt: number | null;
  /** Radius of the circle over home, m, for one that waits there on its wing. */
  radius: number;
}

/** The parameters `returnModel` reads, to ask a vehicle for. */
export function returnParams(v: Pick<FleetVehicle, "firmware" | "class" | "vtol">): string[] {
  const plane = v.class === "plane";
  if (v.firmware === "px4") return v.class === "copter" || plane ? ["RTL_RETURN_ALT", "RTL_LAND_DELAY", ...(plane ? ["RTL_DESCEND_ALT", "NAV_LOITER_RAD"] : [])] : [];
  if (v.firmware !== "ardupilot") return [];
  if (plane) return ["RTL_ALTITUDE", "RTL_RADIUS", "WP_LOITER_RAD", ...(v.vtol === "yes" ? ["Q_RTL_MODE", "Q_RTL_ALT"] : [])];
  return v.class === "copter" ? ["RTL_ALT", "RTL_SPEED", "RTL_LOIT_TIME"] : [];
}

export function returnModel(v: Pick<FleetVehicle, "firmware" | "class" | "vtol">, params: Params = {}): ReturnModel {
  const p = (n: string) => paramValue(params, n, v.firmware);
  const { rtlAlt, rtlSlope, rtlSpeed, rtlLoiterS, fixedWing } = vehicleSpeeds(params, v.firmware, v.class, v.vtol === "yes").model;
  const known = v.firmware === "ardupilot" || v.firmware === "px4";
  const plane = v.class === "plane";
  const px4 = v.firmware === "px4";
  return {
    // Another autopilot's own return height isn't known: the height it has.
    rtlAlt: known ? rtlAlt : null,
    rtlSlope,
    rtlSpeed,
    rtlLoiterS,
    fixedWing,
    waitAlt: px4 && plane ? (p("RTL_DESCEND_ALT") ?? 30) : null,
    radius: !plane ? 0 : Math.abs(px4 ? (p("NAV_LOITER_RAD") ?? 80) : p("RTL_RADIUS") || (p("WP_LOITER_RAD") ?? 60)),
  };
}

/** A route as flown, and its Return: when it starts, and the circle it ends on (0: it lands, or hovers). */
export interface Flown {
  track: TrackPoint[];
  ret: { t: number; circle: number } | null;
  /** Points of `track` for one time through the plan; the rest are the passes after it of a jump without end. */
  once: number;
  /** A jump repeats without end. */
  endless: boolean;
}

/** Rounds a jump without end is flown at least, so the check sees one vehicle start its next while another is on the one before. */
const MIN_ROUNDS = 3;

/**
 * The rows in the order they are flown, every repeat of a DO_JUMP included.
 * A jump without end is flown `rounds` times; what comes after it never is.
 */
function flown(items: MissionItem[], rounds: number): { order: number[]; once: number; endless: boolean } {
  const { order, endless } = flightOrder(items);
  if (!endless) return { order, once: order.length, endless };
  const forever = (it: MissionItem) => it.command === CMD.DO_JUMP && it.param2 < 0;
  const more = flightOrder(items.map((it) => (forever(it) ? { ...it, param2: rounds - 1 } : it))).order;
  const last = items.findIndex((it, i) => i > 0 && forever(it));
  const end = last < 0 ? -1 : more.findIndex((i) => i > last);
  return { order: end < 0 ? more : more.slice(0, end), once: order.length, endless };
}

/** The points of `flyRoute`. */
export function track(items: MissionItem[], start: { lat: number; lon: number }, speed: number, delay: number, homeAlt?: number, back?: ReturnModel): TrackPoint[] {
  return flyRoute(items, start, speed, delay, homeAlt, back).track;
}

/**
 * Where the vehicle is over time when it starts `delay` s in, from `start`
 * on the ground: climb for a takeoff, straight legs at `speed` (changed by
 * DO_CHANGE_SPEED), waits where the item holds, home again for a return at
 * the vehicle's own return height (`back`; without it, the height it has).
 * Heights are above the vehicle's home; `homeAlt` (sea level) turns
 * sea-level rows into that. A jump without end goes on until it has done two
 * rounds after `latest`, when the last vehicle starts.
 */
export function flyRoute(items: MissionItem[], start: { lat: number; lon: number }, speed: number, delay: number, homeAlt?: number, back?: ReturnModel, latest = delay): Flown {
  const r = flyRounds(items, start, speed, delay, homeAlt, back, MIN_ROUNDS);
  if (!r.endless) return r;
  const lap = (r.track[r.track.length - 1].t - r.track[r.once - 1].t) / (MIN_ROUNDS - 1);
  const rounds = lap > 0 ? Math.min(MAX_ROUNDS, MIN_ROUNDS + Math.ceil((latest - delay) / lap)) : MIN_ROUNDS;
  return rounds > MIN_ROUNDS ? flyRounds(items, start, speed, delay, homeAlt, back, rounds) : r;
}
const MAX_ROUNDS = 100;

function flyRounds(items: MissionItem[], start: { lat: number; lon: number }, speed: number, delay: number, homeAlt: number | undefined, back: ReturnModel | undefined, rounds: number): Flown {
  let v = speed > 0 ? speed : 5;
  let up = CLIMB;
  let down = CLIMB;
  let t = delay;
  let cur: TrackPoint = { t, lat: start.lat, lon: start.lon, alt: 0 };
  const out: TrackPoint[] = [cur];
  let ret: Flown["ret"] = null;
  const f = localFrame(start.lat, start.lon);
  // Going down to the ground has speeds of its own (landing, package drop): a descent speed set in the mission is for the legs.
  const go = (lat: number, lon: number, alt: number) => {
    const a = f.to(cur.lat, cur.lon);
    const b = f.to(lat, lon);
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    t += Math.max(d / v, alt >= cur.alt ? (alt - cur.alt) / up : (cur.alt - alt) / (alt > 0 ? down : CLIMB));
    cur = { t, lat, lon, alt };
    out.push(cur);
  };
  const hold = (s: number) => {
    if (s <= 0) return;
    t += s;
    cur = { ...cur, t };
    out.push(cur);
  };
  const { order, once, endless } = flown(items, rounds);
  let first = 0;
  for (const [k, i] of order.entries()) {
    if (k === once) first = out.length;
    const it = items[i];
    const set = speedChange(it);
    if (set?.sets === "up") up = set.v;
    else if (set?.sets === "down") down = set.v;
    else if (set) v = set.v;
    else if (it.command === CMD.NAV_TAKEOFF || it.command === 84) go(cur.lat, cur.lon, Math.max(cur.alt, heightAboveHome(it, homeAlt)));
    else if (it.command === CMD.NAV_RETURN_TO_LAUNCH) {
      const own = back?.rtlAlt ?? null;
      const alt = own === null ? cur.alt : back?.rtlSlope ? own : Math.max(cur.alt, own);
      const stays = !!back && (back.fixedWing || back.rtlLoiterS < 0);
      ret = { t, circle: stays ? back.radius : 0 };
      // Up to its return height first, unless it gets there on the way.
      if (!back?.rtlSlope && alt > cur.alt) go(cur.lat, cur.lon, alt);
      v = back?.rtlSpeed ?? v;
      go(start.lat, start.lon, alt);
      if (stays) {
        // It waits over home, and flies no rows after this one.
        if (back.waitAlt !== null) go(start.lat, start.lon, back.waitAlt);
        break;
      }
      hold(back?.rtlLoiterS ?? 0);
      go(start.lat, start.lon, 0);
    } else if (LAND_CMDS.includes(it.command) && !isNavWithPosition(it)) go(cur.lat, cur.lon, 0);
    else if (keepsHeight(it)) {
      // Over the spot at the height it has, down with the package, up again.
      const alt = cur.alt;
      if (isRoutePoint(it)) go(it.x, it.y, alt);
      go(cur.lat, cur.lon, 0);
      go(cur.lat, cur.lon, alt);
    } else if (isRoutePoint(it)) go(it.x, it.y, LAND_CMDS.includes(it.command) ? 0 : heightAboveHome(it, homeAlt));
    const h = commandDef(it.command)?.holdS;
    if (h) hold(h([it.param1, it.param2, it.param3, it.param4]));
  }
  return { track: out, ret, once: first || out.length, endless };
}

/** Where a track is at time `t` (on its start spot before, at its end after). */
export function at(tr: TrackPoint[], t: number): TrackPoint {
  if (t <= tr[0].t) return { ...tr[0], t };
  for (let i = 1; i < tr.length; i++) {
    const b = tr[i];
    if (t <= b.t) {
      const a = tr[i - 1];
      const k = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
      return { t, lat: a.lat + (b.lat - a.lat) * k, lon: a.lon + (b.lon - a.lon) * k, alt: a.alt + (b.alt - a.alt) * k };
    }
  }
  return { ...tr[tr.length - 1], t };
}

export interface Closest {
  a: number;
  b: number;
  /** Closest distance, metres (3D). */
  dist: number;
  /** Seconds after the first start. */
  t: number;
  lat: number;
  lon: number;
}

/** A track to compare: its points, and its home's sea-level height when known. */
export interface SepTrack {
  sysid: number;
  track: TrackPoint[];
  base?: number;
  /** It ends circling where its track ends, with this radius, m. */
  circle?: number;
  /** It doesn't end where its track does, but flies on (a jump without end): nothing is known after that. */
  endless?: boolean;
}

/** Between `x` and `y`, at `r` from 0 to 1. */
const mix = (x: number[], y: number[], r: number) => x.map((v, c) => v + (y[c] - v) * r);

/**
 * One vehicle circles with `radius` around where it is while the other moves
 * from one point to the next: how close they can come, at steps along the way
 * and where the way crosses the circle.
 */
function passCircle(pa: number[], qa: number[], pb: number[], qb: number[], radius: number, found: (r: number, dist: number) => void) {
  const gap = (r: number) => {
    const x = mix(pa, pb, r);
    const y = mix(qa, qb, r);
    return { d: Math.hypot(x[0] - y[0], x[1] - y[1]), z: x[2] - y[2] };
  };
  const at = Array.from({ length: 17 }, (_, k) => k / 16);
  // d² = |d0 + dv·r|² = radius²
  const [ex, ny] = [pa[0] - qa[0], pa[1] - qa[1]];
  const [dx, dy] = [pb[0] - qb[0] - ex, pb[1] - qb[1] - ny];
  const a = dx * dx + dy * dy;
  const b = ex * dx + ny * dy;
  const disc = b * b - a * (ex * ex + ny * ny - radius * radius);
  if (a > 1e-9 && disc >= 0) at.push((-b - Math.sqrt(disc)) / a, (-b + Math.sqrt(disc)) / a);
  for (const r of at) {
    if (r < 0 || r > 1) continue;
    const { d, z } = gap(r);
    found(r, Math.hypot(d - radius, z));
  }
}

/** Closest two circles of radius `r` and `q` come to each other with their centres `d` apart (radius 0: a point). */
function circleGap(d: number, r: number, q: number) {
  return Math.max(0, d - r - q, Math.abs(r - q) - d);
}

/**
 * The closest approach of every pair of vehicles while at least one of them
 * is in the air. Exact: between two corners of either track both move in
 * straight lines, so the closest point of each such stretch is solved, not
 * sampled. Heights compare by sea level when every home's is known, else
 * above each one's own home. Sorted closest first.
 */
export function separation(tracks: SepTrack[]): Closest[] {
  if (tracks.length < 2) return [];
  const f = localFrame(tracks[0].track[0].lat, tracks[0].track[0].lon);
  const useBase = tracks.every((x) => x.base !== undefined && Number.isFinite(x.base));
  // Each track in metres, computed once: t, east, north, height, height above home.
  const m = tracks.map((x) => {
    const b = useBase ? x.base! : 0;
    const a = new Float64Array(x.track.length * 5);
    x.track.forEach((p, k) => {
      const [e, n] = f.to(p.lat, p.lon);
      a.set([p.t, e, n, p.alt + b, p.alt], k * 5);
    });
    return a;
  });
  const out: Closest[] = [];
  const pos = (a: Float64Array, cur: { i: number }, t: number, o: number[]) => {
    const n = a.length / 5;
    while (cur.i < n - 1 && a[(cur.i + 1) * 5] <= t) cur.i++;
    const i = cur.i;
    if (t <= a[0] || i >= n - 1) {
      const k = t <= a[0] ? 0 : (n - 1) * 5;
      for (let c = 0; c < 4; c++) o[c] = a[k + 1 + c];
      return;
    }
    const t0 = a[i * 5];
    const t1 = a[(i + 1) * 5];
    const r = t1 > t0 ? (t - t0) / (t1 - t0) : 1;
    for (let c = 0; c < 4; c++) o[c] = a[i * 5 + 1 + c] + (a[(i + 1) * 5 + 1 + c] - a[i * 5 + 1 + c]) * r;
  };
  for (let i = 0; i < tracks.length; i++) {
    for (let j = i + 1; j < tracks.length; j++) {
      const p = m[i];
      const q = m[j];
      // Every time either track turns, climbs or stops.
      const ts: number[] = [];
      for (let k = 0; k < p.length; k += 5) ts.push(p[k]);
      for (let k = 0; k < q.length; k += 5) ts.push(q[k]);
      ts.sort((x, y) => x - y);
      const endOf = (a: Float64Array, k: number) => (tracks[k].endless ? a[a.length - 5] : Infinity);
      const until = Math.min(endOf(p, i), endOf(q, j));
      const cp = { i: 0 };
      const cq = { i: 0 };
      const pa = [0, 0, 0, 0];
      const qa = [0, 0, 0, 0];
      const pb = [0, 0, 0, 0];
      const qb = [0, 0, 0, 0];
      pos(p, cp, ts[0], pa);
      pos(q, cq, ts[0], qa);
      let best = Infinity;
      let bt = 0;
      let bx = 0;
      let by = 0;
      const note = (t: number, d: number, x: number[], y: number[]) => {
        if (d >= best) return;
        best = d;
        bt = t;
        bx = (x[0] + y[0]) / 2;
        by = (x[1] + y[1]) / 2;
      };
      const consider = (t: number, x: number[], y: number[]) => note(t, Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]), x, y);
      const airborne = (x: number[], y: number[]) => x[3] >= 1 || y[3] >= 1;
      // A vehicle that waits on its wing is somewhere on its circle, not over its centre.
      const rp = tracks[i].circle ?? 0;
      const rq = tracks[j].circle ?? 0;
      const pEnd = rp > 0 ? p[p.length - 5] : Infinity;
      const qEnd = rq > 0 ? q[q.length - 5] : Infinity;
      if (airborne(pa, qa)) consider(ts[0], pa, qa);
      for (let k = 1; k < ts.length; k++) {
        const t0 = ts[k - 1];
        const t1 = ts[k];
        if (t1 > until) break;
        if (t1 <= t0) continue;
        pos(p, cp, t1, pb);
        pos(q, cq, t1, qb);
        const circling = t0 >= pEnd ? rp : t0 >= qEnd ? rq : 0;
        if (circling > 0) passCircle(pa, qa, pb, qb, circling, (r, d) => note(t0 + (t1 - t0) * r, d, mix(pa, pb, r), mix(qa, qb, r)));
        // Both on the ground at their own spots all along: not a meeting.
        else if (airborne(pa, qa) || airborne(pb, qb)) {
          // Gap between them moves in a straight line over this stretch.
          const d0 = [pa[0] - qa[0], pa[1] - qa[1], pa[2] - qa[2]];
          const dv = [pb[0] - qb[0] - d0[0], pb[1] - qb[1] - d0[1], pb[2] - qb[2] - d0[2]];
          const vv = dv[0] * dv[0] + dv[1] * dv[1] + dv[2] * dv[2];
          const r = vv > 1e-12 ? Math.min(1, Math.max(0, -(d0[0] * dv[0] + d0[1] * dv[1] + d0[2] * dv[2]) / vv)) : 0;
          consider(t0 + (t1 - t0) * r, mix(pa, pb, r), mix(qa, qb, r));
        }
        pa.splice(0, 4, ...pb);
        qa.splice(0, 4, ...qb);
      }
      // From then on: the circling one passes the closest point of its circle again and again.
      if (rp > 0 || rq > 0) note(ts[ts.length - 1], Math.hypot(circleGap(Math.hypot(pa[0] - qa[0], pa[1] - qa[1]), rp, rq), pa[2] - qa[2]), pa, qa);
      if (best === Infinity) continue;
      const [lat, lon] = f.from(bx, by);
      out.push({ a: tracks[i].sysid, b: tracks[j].sysid, dist: best, t: bt, lat, lon });
    }
  }
  return out.sort((x, y) => x.dist - y.dist);
}

/** A track to draw: lines without the legs a repeat flies again (dashes on top of each other fill in). */
export function drawnTrack(tr: TrackPoint[]): TrackPoint[][] {
  const seen = new Set<string>();
  const lines: TrackPoint[][] = [];
  let line: TrackPoint[] = [];
  for (let i = 1; i < tr.length; i++) {
    const a = tr[i - 1];
    const b = tr[i];
    const key = `${a.lat},${a.lon},${a.alt}>${b.lat},${b.lon},${b.alt}`;
    if (seen.has(key)) {
      if (line.length) lines.push(line);
      line = [];
      continue;
    }
    seen.add(key);
    if (!line.length) line.push(a);
    line.push(b);
  }
  if (line.length) lines.push(line);
  return lines;
}

/** Flown length (horizontal, m) and time (s, without the start delay) of a track. */
export function trackStats(tr: TrackPoint[]) {
  let dist = 0;
  const f = localFrame(tr[0].lat, tr[0].lon);
  for (let i = 1; i < tr.length; i++) {
    const a = f.to(tr[i - 1].lat, tr[i - 1].lon);
    const b = f.to(tr[i].lat, tr[i].lon);
    dist += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return { dist, time: tr[tr.length - 1].t - tr[0].t };
}

// ------------------------------------------------------------------ checks

/** A translation key with values. */
export interface Msg {
  key: string;
  vars?: Record<string, string | number>;
}

export interface VehicleCheck {
  sysid: number;
  /** Things that stop this vehicle getting the mission. */
  blocks: Msg[];
  warnings: Msg[];
}

const VTOL_CMDS = [84, 85];

/**
 * What to know about each vehicle before it gets its mission: link, GPS,
 * battery, whether it can fly this kind of plan, whether it is flying a
 * mission now, and whether its route leaves the fence.
 */
const msg = (key: string, vars?: Msg["vars"]): Msg => ({ key: `fleetMission.check.${key}`, vars });

/** What stops a vehicle getting any mission at all (it then gets no share). */
export function vehicleBlocks(v: FleetVehicle): Msg[] {
  const blocks: Msg[] = [];
  if (!v.commands?.supported) blocks.push(msg("unsupported"));
  if (!v.commands?.mission) blocks.push(msg("noMission"));
  if (v.health === "lost") blocks.push(msg("linkLost"));
  return blocks;
}

export function checkVehicle(v: FleetVehicle, items: MissionItem[], zones: FenceZone[], union = false): VehicleCheck {
  const blocks = vehicleBlocks(v);
  const warnings: Msg[] = [];
  const m = msg;
  if (v.health === "stale") warnings.push(m("linkStale"));
  if (v.gps_fix < 3) warnings.push(m("noGps"));
  if (v.battery_remaining >= 0 && v.battery_remaining < 30) warnings.push(m("lowBattery", { pct: v.battery_remaining }));
  if (v.armed && v.commands?.mission && v.mode === v.commands.mission) warnings.push(m("inMission"));
  const ground = v.class === "rover" || v.class === "boat" || v.class === "sub";
  if (ground && items.some((it) => it.command === CMD.NAV_TAKEOFF || VTOL_CMDS.includes(it.command))) warnings.push(m("groundTakeoff"));
  if (v.vtol !== "yes" && items.some((it) => VTOL_CMDS.includes(it.command))) warnings.push(m("needsVtol"));
  if (v.class === "plane" && v.vtol !== "yes" && !items.some((it) => it.command === CMD.NAV_TAKEOFF)) warnings.push(m("planeNoTakeoff"));
  const out = fenceBreach(items, zones, union);
  if (out !== null) warnings.push(m("outsideFence", { n: out }));
  return { sysid: v.sysid, blocks, warnings };
}

/** The first row (app numbering) outside the fence, or null. `union`: one keep-in zone is enough (fenceUnion). */
export function fenceBreach(items: MissionItem[], zones: FenceZone[], union = false): number | null {
  if (!zones.length) return null;
  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    if (!isRoutePoint(it)) continue;
    if (breachAt(zones, { lat: it.x, lon: it.y }, union)) return i;
  }
  return null;
}

// ------------------------------------------------------------------ all together

/**
 * The mission with a speed change to `speed` m/s right after its takeoff,
 * unless it sets its own speed before the route starts, so each vehicle flies
 * the speed the timing and the separation check were worked out for.
 * Planes get an airspeed, everything else a ground speed.
 */
export function withSpeed(items: MissionItem[], speed: number, plane: boolean): MissionItem[] {
  if (!(speed > 0) || items.length < 2) return items;
  const firstRoute = items.findIndex((it, i) => i > 0 && isRoutePoint(it));
  if (firstRoute < 0) return items;
  if (items.slice(1, firstRoute).some((it) => speedChange(it)?.sets === "cruise")) return items;
  const tk = items.findIndex((it, i) => i > 0 && i < firstRoute && (it.command === CMD.NAV_TAKEOFF || it.command === 84));
  const at = tk > 0 ? tk + 1 : 1;
  const row: MissionItem = { seq: at, frame: 2, command: CMD.DO_CHANGE_SPEED, autocontinue: true, param1: plane ? 0 : 1, param2: speed, param3: -1, param4: 0, x: 0, y: 0, z: 0 };
  // Jumps past the new row move down by one.
  const moved = items.map((it) => (it.command === CMD.DO_JUMP && it.param1 >= at ? { ...it, param1: it.param1 + 1 } : it));
  return renumber([...moved.slice(0, at), row, ...moved.slice(at)]);
}

export interface SyncRow {
  sysid: number;
  /** Position in the pattern, 0 = left-most (offset) or first share (split). */
  slot: number;
  items: MissionItem[];
  /** Seconds after the first vehicle starts. */
  delay: number;
  /** Length (m) and time (s) of its route, repeats included; of one pass when a jump never ends (`endless`). */
  dist: number;
  time: number;
  endless: boolean;
  check: VehicleCheck;
  track: TrackPoint[];
  /** Home's sea-level height, when known. */
  homeAlt?: number;
  /** Seconds after the first vehicle starts when it begins its Return; null without one. */
  returnAt: number | null;
  /** Radius of the circle it ends on over home, m. */
  circle?: number;
}

export interface SyncPlan {
  rows: SyncRow[];
  /** Vehicles left out, with why (no position yet, no link, can't fly missions). */
  left: VehicleCheck[];
  /** Closest approach of each pair, closest first. */
  closest: Closest[];
  /** The closest pair comes nearer than the minimum. */
  tooClose: boolean;
  /** They do so on their way home or over it, where the height step is gone: each flies at its own return height. */
  onReturn: boolean;
}

/**
 * Everything the "Send to fleet" card shows: each vehicle's mission, start
 * delay, length, time and checks, and how close the routes come.
 */
export function planSync(items: MissionItem[], vehicles: FleetVehicle[], o: SyncOptions, zones: FenceZone[] = [], union: (sysid: number) => boolean = () => false, back: (v: FleetVehicle) => ReturnModel = returnModel, guessed: (v: FleetVehicle) => boolean = () => false): SyncPlan {
  const left: VehicleCheck[] = [];
  const starts: Start[] = [];
  const homes: Record<number, { lat: number; lon: number }> = {};
  for (const v of vehicles) {
    // A vehicle that can't take a mission gets no share and no slot.
    const blocks = vehicleBlocks(v);
    if (blocks.length) {
      left.push({ sysid: v.sysid, blocks, warnings: [] });
      continue;
    }
    if (v.has_home) homes[v.sysid] = { lat: v.home_lat, lon: v.home_lon };
    if (v.has_position) starts.push({ sysid: v.sysid, lat: v.lat, lon: v.lon });
    else if (v.has_home) starts.push({ sysid: v.sysid, lat: v.home_lat, lon: v.home_lon });
    else left.push({ sysid: v.sysid, blocks: [{ key: "fleetMission.check.noPosition" }], warnings: [] });
  }
  const built = buildMissions(items, starts, o, homes);
  const rows: SyncRow[] = built.map((b, slot) => {
    const v = vehicles.find((x) => x.sysid === b.sysid)!;
    const s = starts.find((x) => x.sysid === b.sysid)!;
    const delay = slot * Math.max(0, o.gap);
    // Fly the speed the timing assumes, not each vehicle's own cruise speed.
    const items = withSpeed(b.items, o.speed, v.class === "plane");
    const homeAlt = v.has_home ? v.home_alt : undefined;
    const { track: tr, ret, once, endless } = flyRoute(items, s, o.speed, delay, homeAlt, back(v), (built.length - 1) * Math.max(0, o.gap));
    const st = trackStats(tr.slice(0, once));
    const placed = placeZones(zones, homes[v.sysid] ?? null);
    const check = checkVehicle(v, items, placed, union(v.sysid));
    // Every row inside, but not all of the way between them or home.
    const inside = !check.warnings.some((w) => w.key.endsWith(".outsideFence"));
    if (placed.length && inside && drawnTrack(tr).some((line) => line.some((p, i) => i > 0 && legBreaches(placed, line[i - 1], p, union(v.sysid))))) check.warnings.push(msg("crossesFence"));
    if (ret && guessed(v)) check.warnings.push(msg("returnGuessed"));
    return { sysid: b.sysid, slot, items, delay, dist: st.dist, time: st.time, check, track: tr, homeAlt, returnAt: ret?.t ?? null, circle: ret?.circle, endless };
  });
  const closest = separation(rows.map((r) => ({ sysid: r.sysid, track: r.track, base: r.homeAlt, circle: r.circle, endless: r.endless })));
  const c = closest[0];
  const tooClose = !!c && c.dist < o.minSep;
  const homing = (sysid: number) => {
    const at = rows.find((r) => r.sysid === sysid)?.returnAt ?? null;
    return at !== null && c.t >= at;
  };
  return { rows, left, closest, tooClose, onReturn: tooClose && homing(c.a) && homing(c.b) };
}
