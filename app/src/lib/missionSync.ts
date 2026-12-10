// One flight plan for several vehicles: each gets its own copy, moved
// sideways, stepped in height, or given its own share of the survey lanes,
// and the routes are checked against each other over time before anything
// is sent. Pure functions (tested); the card is FleetMissionPanel.tsx.
import type { FleetVehicle, MissionItem } from "./core";
import { CMD, isNavWithPosition, renumber, usesAlt } from "./mission";
import { commandDef } from "./missionCommands";
import { inZone, type FenceZone } from "./geofence";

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

/** Rows that have a place on the map (not home). */
function routeRows(items: MissionItem[]) {
  const out: number[] = [];
  items.forEach((it, i) => i > 0 && isNavWithPosition(it) && out.push(i));
  return out;
}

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
    // Right-hand normal of the legs into and out of this point.
    const legIn = k > 0 ? norm(p[k][0] - p[k - 1][0], p[k][1] - p[k - 1][1]) : null;
    const legOut = k < p.length - 1 ? norm(p[k + 1][0] - p[k][0], p[k + 1][1] - p[k][1]) : null;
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

/** Raise every row that has a height by `dz` metres (not landings). */
export function raise(items: MissionItem[], dz: number): MissionItem[] {
  if (!dz) return items;
  return items.map((it, i) => (i > 0 && usesAlt(it) && it.command !== CMD.NAV_LAND ? { ...it, z: it.z + dz } : it));
}

/** Plain waypoints, the rows a survey's lanes are made of. */
const LANE_CMDS: number[] = [CMD.NAV_WAYPOINT, 82];

/**
 * Split the waypoints between `n` vehicles: each gets the rows before the
 * first waypoint (takeoff, camera settings), its own run of waypoints with
 * the settings that applied there, and the rows after the last waypoint
 * (return, landing). Runs have about the same length; when the waypoints come
 * in pairs (survey lanes) a run never cuts a lane in two.
 */
export function splitRoute(items: MissionItem[], n: number): MissionItem[][] {
  const wps = items.map((it, i) => (i > 0 && LANE_CMDS.includes(it.command) && isNavWithPosition(it) ? i : -1)).filter((i) => i >= 0);
  // Survey lanes come in pairs: a share is whole lanes, and the short leg
  // between two lanes belongs to nobody. Any other route is shared by legs,
  // so a share ends on the waypoint where the next one starts.
  const lanes = wps.length % 2 === 0 && wps.length >= 2 * n;
  const units = lanes ? wps.length / 2 : wps.length - 1;
  if (n <= 1 || units < n) return Array.from({ length: Math.max(1, n) }, () => items.map((it) => ({ ...it })));
  const first = wps[0];
  const last = wps[wps.length - 1];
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
  const step = lanes ? 2 : 1;
  // Where each share starts, as an index into wps; the last entry ends the last share.
  const cuts = [0];
  for (let s = 1; s < n; s++) {
    const want = (total * s) / n;
    const lo = cuts[s - 1] + step;
    const hi = (lanes ? wps.length : wps.length - 1) - (n - s) * step;
    let best = lo;
    for (let k = lo; k <= hi; k += step) if (Math.abs(along[k] - want) < Math.abs(along[best] - want)) best = k;
    cuts.push(best);
  }
  cuts.push(lanes ? wps.length : wps.length - 1);
  const out: MissionItem[][] = [];
  for (let s = 0; s < n; s++) {
    const from = wps[cuts[s]] - first;
    // Lanes: up to the next share's first waypoint. Legs: up to and with it.
    let end = lanes ? (cuts[s + 1] < wps.length ? wps[cuts[s + 1]] - first : body.length) : wps[cuts[s + 1]] - first + 1;
    if (s === n - 1) end = body.length;
    // Settings rows (camera trigger, speed) that came before this share,
    // the latest of each command, so a share starts as the whole plan would.
    const carried = new Map<number, MissionItem>();
    for (const it of body.slice(0, from)) if (!isNavWithPosition(it) && it.command !== CMD.DO_JUMP && commandDef(it.command)?.cat !== "nav") carried.set(it.command, it);
    // Trailing settings rows belong to the next share (they set it up).
    while (s < n - 1 && end > from && !isNavWithPosition(body[end - 1])) end--;
    out.push(renumber([...head, ...carried.values(), ...body.slice(from, end), ...tail].map((it) => ({ ...it }))));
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
      const k = o.spread === "centre" ? i - (n - 1) / 2 : o.spread === "right" ? i : -i;
      m = offsetRoute(items, k * o.side);
    }
    m = raise(m, i * o.altStep);
    const home = homes[sysid];
    if (home && m[0]) m = [{ ...m[0], x: home.lat, y: home.lon }, ...m.slice(1)];
    return { sysid, items: renumber(m) };
  });
}

// ------------------------------------------------------------------ timing

/** A point of a flown route: seconds after the first start, position, height above home. */
export interface TrackPoint {
  t: number;
  lat: number;
  lon: number;
  alt: number;
}

const CLIMB = 2.5;

/**
 * Where the vehicle is over time when it starts `delay` s in, from `start`
 * on the ground: climb for a takeoff, straight legs at `speed` (changed by
 * DO_CHANGE_SPEED), waits where the item holds, home again for a return.
 */
export function track(items: MissionItem[], start: { lat: number; lon: number }, speed: number, delay: number): TrackPoint[] {
  let v = speed > 0 ? speed : 5;
  let t = delay;
  let cur: TrackPoint = { t, lat: start.lat, lon: start.lon, alt: 0 };
  const out: TrackPoint[] = [cur];
  const f = localFrame(start.lat, start.lon);
  const go = (lat: number, lon: number, alt: number) => {
    const a = f.to(cur.lat, cur.lon);
    const b = f.to(lat, lon);
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    t += Math.max(d / v, Math.abs(alt - cur.alt) / CLIMB);
    cur = { t, lat, lon, alt };
    out.push(cur);
  };
  const hold = (s: number) => {
    if (s <= 0) return;
    t += s;
    cur = { ...cur, t };
    out.push(cur);
  };
  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    if (it.command === CMD.DO_CHANGE_SPEED && it.param2 > 0) v = it.param2;
    else if (it.command === CMD.NAV_TAKEOFF || it.command === 84) go(cur.lat, cur.lon, Math.max(cur.alt, it.z));
    else if (it.command === CMD.NAV_RETURN_TO_LAUNCH) {
      go(start.lat, start.lon, cur.alt);
      go(start.lat, start.lon, 0);
    } else if ((it.command === CMD.NAV_LAND || it.command === 85) && !isNavWithPosition(it)) go(cur.lat, cur.lon, 0);
    else if (isNavWithPosition(it)) go(it.x, it.y, it.command === CMD.NAV_LAND || it.command === 85 ? 0 : it.z);
    const h = commandDef(it.command)?.holdS;
    if (h) hold(h([it.param1, it.param2, it.param3, it.param4]));
  }
  return out;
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

/** Walks a track forward in time; each call must not go back in time. */
function walker(tr: TrackPoint[]) {
  let i = 1;
  return (t: number): TrackPoint => {
    if (t <= tr[0].t) return tr[0];
    while (i < tr.length && tr[i].t < t) i++;
    if (i >= tr.length) return tr[tr.length - 1];
    const a = tr[i - 1];
    const b = tr[i];
    const k = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
    return { t, lat: a.lat + (b.lat - a.lat) * k, lon: a.lon + (b.lon - a.lon) * k, alt: a.alt + (b.alt - a.alt) * k };
  };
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

/**
 * The closest approach of every pair of vehicles while at least one of them
 * is in the air, sampled each `step` s. Sorted closest first.
 */
export function separation(tracks: { sysid: number; track: TrackPoint[] }[], step = 1): Closest[] {
  if (tracks.length < 2) return [];
  const end = Math.max(...tracks.map((x) => x.track[x.track.length - 1].t));
  const f = localFrame(tracks[0].track[0].lat, tracks[0].track[0].lon);
  // Every vehicle's position at each sample time, in metres, computed once.
  const n = Math.floor(end / step) + 2;
  const xyz = tracks.map((x) => {
    const w = walker(x.track);
    const a = new Float64Array(n * 3);
    for (let k = 0; k < n; k++) {
      const p = w(k * step);
      const [e, no] = f.to(p.lat, p.lon);
      a[k * 3] = e;
      a[k * 3 + 1] = no;
      a[k * 3 + 2] = p.alt;
    }
    return a;
  });
  const out: Closest[] = [];
  for (let i = 0; i < tracks.length; i++) {
    for (let j = i + 1; j < tracks.length; j++) {
      const p = xyz[i];
      const q = xyz[j];
      let best = Infinity;
      let bk = -1;
      for (let k = 0; k < n; k++) {
        const o = k * 3;
        // Both still (or again) on the ground at their own spots.
        if (p[o + 2] < 1 && q[o + 2] < 1) continue;
        const d = Math.hypot(p[o] - q[o], p[o + 1] - q[o + 1], p[o + 2] - q[o + 2]);
        if (d < best) {
          best = d;
          bk = k;
        }
      }
      if (bk < 0) continue;
      const o = bk * 3;
      const [lat, lon] = f.from((p[o] + q[o]) / 2, (p[o + 1] + q[o + 1]) / 2);
      out.push({ a: tracks[i].sysid, b: tracks[j].sysid, dist: best, t: bk * step, lat, lon });
    }
  }
  return out.sort((x, y) => x.dist - y.dist);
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
export function checkVehicle(v: FleetVehicle, items: MissionItem[], zones: FenceZone[]): VehicleCheck {
  const blocks: Msg[] = [];
  const warnings: Msg[] = [];
  const m = (key: string, vars?: Msg["vars"]): Msg => ({ key: `fleetMission.check.${key}`, vars });
  if (!v.commands?.supported) blocks.push(m("unsupported"));
  if (!v.commands?.mission) blocks.push(m("noMission"));
  if (v.health === "lost") blocks.push(m("linkLost"));
  else if (v.health === "stale") warnings.push(m("linkStale"));
  if (v.gps_fix < 3) warnings.push(m("noGps"));
  if (v.battery_remaining >= 0 && v.battery_remaining < 30) warnings.push(m("lowBattery", { pct: v.battery_remaining }));
  if (v.armed && v.commands?.mission && v.mode === v.commands.mission) warnings.push(m("inMission"));
  const ground = v.class === "rover" || v.class === "boat" || v.class === "sub";
  if (ground && items.some((it) => it.command === CMD.NAV_TAKEOFF || VTOL_CMDS.includes(it.command))) warnings.push(m("groundTakeoff"));
  if (v.vtol !== "yes" && items.some((it) => VTOL_CMDS.includes(it.command))) warnings.push(m("needsVtol"));
  if (v.class === "plane" && v.vtol !== "yes" && !items.some((it) => it.command === CMD.NAV_TAKEOFF)) warnings.push(m("planeNoTakeoff"));
  const out = fenceBreach(items, zones);
  if (out !== null) warnings.push(m("outsideFence", { n: out }));
  return { sysid: v.sysid, blocks, warnings };
}

/** The first row (app numbering) outside the fence, or null. */
export function fenceBreach(items: MissionItem[], zones: FenceZone[]): number | null {
  const keepIn = zones.filter((z) => z.inclusion);
  const keepOut = zones.filter((z) => !z.inclusion);
  if (!keepIn.length && !keepOut.length) return null;
  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    if (!isNavWithPosition(it)) continue;
    const p = { lat: it.x, lon: it.y };
    if ((keepIn.length && !keepIn.some((z) => inZone(p, z))) || keepOut.some((z) => inZone(p, z))) return i;
  }
  return null;
}

// ------------------------------------------------------------------ all together

export interface SyncRow {
  sysid: number;
  /** Position in the pattern, 0 = left-most (offset) or first share (split). */
  slot: number;
  items: MissionItem[];
  /** Seconds after the first vehicle starts. */
  delay: number;
  dist: number;
  time: number;
  check: VehicleCheck;
  track: TrackPoint[];
}

export interface SyncPlan {
  rows: SyncRow[];
  /** Vehicles left out, with why (no position yet). */
  left: VehicleCheck[];
  /** Closest approach of each pair, closest first. */
  closest: Closest[];
  /** The closest pair comes nearer than the minimum. */
  tooClose: boolean;
}

/**
 * Everything the "Send to fleet" card shows: each vehicle's mission, start
 * delay, length, time and checks, and how close the routes come.
 */
export function planSync(items: MissionItem[], vehicles: FleetVehicle[], o: SyncOptions, zones: FenceZone[] = []): SyncPlan {
  const left: VehicleCheck[] = [];
  const starts: Start[] = [];
  const homes: Record<number, { lat: number; lon: number }> = {};
  for (const v of vehicles) {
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
    const tr = track(b.items, s, o.speed, delay);
    const st = trackStats(tr);
    return { sysid: b.sysid, slot, items: b.items, delay, dist: st.dist, time: st.time, check: checkVehicle(v, b.items, zones), track: tr };
  });
  const closest = separation(rows.map((r) => ({ sysid: r.sysid, track: r.track })));
  return { rows, left, closest, tooClose: closest.length > 0 && closest[0].dist < o.minSep };
}
