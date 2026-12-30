// Geofence zones and rally points: the editor copy in the Plan view, the
// conversion to and from MAVLink mission items (MAV_MISSION_TYPE_FENCE and
// _RALLY), and the checks that run before an upload. Pure apart from the
// small store at the bottom.
import { create } from "zustand";
import type { Firmware, MissionItem, Telemetry } from "./core";
import { distanceM } from "./geo";
import { useApp } from "./store";

export interface LatLon {
  lat: number;
  lon: number;
}

/** A keep-in (inclusion) or keep-out (exclusion) zone. */
export interface FenceZone {
  kind: "polygon" | "circle";
  inclusion: boolean;
  /** Polygon: its vertices in order. Circle: points[0] is the centre. */
  points: LatLon[];
  /** Circle radius in metres (0 for a polygon). */
  radius: number;
  /**
   * A keep-in circle around home, wherever that is (ArduPilot 4.8). It is kept
   * without a centre; placeZones gives it one to draw it or check against it.
   */
  home?: true;
}

/** A rally point: a safe place to return to. */
export interface RallyPoint {
  lat: number;
  lon: number;
  /** Metres, in `frame`. */
  alt: number;
  /** What `alt` is measured from: 0 sea level, 10 the ground. Not set: home. */
  frame?: number;
}

export const FENCE_CMD = {
  RETURN_POINT: 5000,
  POLYGON_INCLUSION: 5001,
  POLYGON_EXCLUSION: 5002,
  CIRCLE_INCLUSION: 5003,
  CIRCLE_EXCLUSION: 5004,
  HOME_CIRCLE_INCLUSION: 5005,
} as const;
export const RALLY_CMD = 5100;
const FRAME_GLOBAL = 0;
const FRAME_RELATIVE = 3;

function item(seq: number, command: number, frame: number, p1: number, lat: number, lon: number, alt = 0): MissionItem {
  return {
    seq,
    frame,
    command,
    current: false,
    autocontinue: true,
    param1: p1,
    param2: 0,
    param3: 0,
    param4: 0,
    x: lat,
    y: lon,
    z: alt,
  };
}

/** Zones (and the optional plane return point) as fence mission items. */
export function fenceToItems(zones: FenceZone[], ret: LatLon | null = null): MissionItem[] {
  const out: MissionItem[] = [];
  if (ret) out.push(item(out.length, FENCE_CMD.RETURN_POINT, FRAME_GLOBAL, 0, ret.lat, ret.lon));
  for (const z of zones) {
    if (z.home) out.push(item(out.length, FENCE_CMD.HOME_CIRCLE_INCLUSION, FRAME_GLOBAL, z.radius, 0, 0));
    else if (z.kind === "circle") {
      const c = z.points[0];
      if (!c) continue;
      out.push(item(out.length, z.inclusion ? FENCE_CMD.CIRCLE_INCLUSION : FENCE_CMD.CIRCLE_EXCLUSION, FRAME_GLOBAL, z.radius, c.lat, c.lon));
    } else {
      const cmd = z.inclusion ? FENCE_CMD.POLYGON_INCLUSION : FENCE_CMD.POLYGON_EXCLUSION;
      for (const p of z.points) out.push(item(out.length, cmd, FRAME_GLOBAL, z.points.length, p.lat, p.lon));
    }
  }
  return out;
}

/** Fence mission items back to zones. Unknown items are skipped and counted. */
export function itemsToFence(items: MissionItem[]): {
  zones: FenceZone[];
  ret: LatLon | null;
  skipped: number;
} {
  const zones: FenceZone[] = [];
  let ret: LatLon | null = null;
  let skipped = 0;
  for (let i = 0; i < items.length; ) {
    const it = items[i];
    const c = it.command;
    if (c === 16 && i === 0) {
      // The home row of a file (geoFileItems).
      i++;
    } else if (c === FENCE_CMD.RETURN_POINT) {
      ret = { lat: it.x, lon: it.y };
      i++;
    } else if (c === FENCE_CMD.HOME_CIRCLE_INCLUSION) {
      zones.push({ kind: "circle", inclusion: true, points: [], radius: it.param1, home: true });
      i++;
    } else if (c === FENCE_CMD.CIRCLE_INCLUSION || c === FENCE_CMD.CIRCLE_EXCLUSION) {
      zones.push({
        kind: "circle",
        inclusion: c === FENCE_CMD.CIRCLE_INCLUSION,
        points: [{ lat: it.x, lon: it.y }],
        radius: it.param1,
      });
      i++;
    } else if (c === FENCE_CMD.POLYGON_INCLUSION || c === FENCE_CMD.POLYGON_EXCLUSION) {
      // param1 holds the vertex count; the vertices follow one another.
      const n = Math.max(1, Math.round(it.param1) || 1);
      const pts: LatLon[] = [];
      while (i < items.length && pts.length < n && items[i].command === c) {
        pts.push({ lat: items[i].x, lon: items[i].y });
        i++;
      }
      zones.push({
        kind: "polygon",
        inclusion: c === FENCE_CMD.POLYGON_INCLUSION,
        points: pts,
        radius: 0,
      });
    } else {
      skipped++;
      i++;
    }
  }
  return { zones, ret, skipped };
}

export function rallyToItems(points: RallyPoint[]): MissionItem[] {
  return points.map((p, i) => item(i, RALLY_CMD, p.frame ?? FRAME_RELATIVE, 0, p.lat, p.lon, p.alt));
}

/** The rally point with its altitude measured from `frame` (a MAV_FRAME; the _INT ones mean the same). */
export function rallyIn(p: RallyPoint, frame: number | null | undefined): RallyPoint {
  const { lat, lon, alt } = p;
  const f = frame === 5 ? FRAME_GLOBAL : frame === 11 ? 10 : frame;
  return f === FRAME_GLOBAL || f === 10 ? { lat, lon, alt, frame: f } : { lat, lon, alt };
}

export function itemsToRally(items: MissionItem[]): RallyPoint[] {
  return items.filter((it) => it.command === RALLY_CMD).map((it) => rallyIn({ lat: it.x, lon: it.y, alt: it.z }, it.frame));
}

/** Which list a loaded file holds, from its commands. */
export function fileKind(items: MissionItem[]): "mission" | "fence" | "rally" {
  const body = items.filter((it) => it.command !== 16 || it.seq !== 0);
  if (body.length && body.every((it) => it.command >= 5000 && it.command <= FENCE_CMD.HOME_CIRCLE_INCLUSION)) return "fence";
  if (body.length && body.every((it) => it.command === RALLY_CMD)) return "rally";
  return "mission";
}

/**
 * A fence or rally list as a .waypoints file has it: after a home row, which
 * Mission Planner writes too, and takes for granted: it drops the first row of
 * every such file it opens.
 */
export function geoFileItems(items: MissionItem[], home: LatLon | null): MissionItem[] {
  return [item(0, 16, FRAME_GLOBAL, 0, home?.lat ?? 0, home?.lon ?? 0), ...items.map((it, i) => ({ ...it, seq: i + 1 }))];
}

/** Put a fence or rally list read from a file into its layer. False: `items` is a mission. */
export function openGeoItems(items: MissionItem[]): { layer: "fence" | "rally"; skipped: number } | null {
  const layer = fileKind(items);
  if (layer === "mission") return null;
  const set = useGeo.getState().set;
  if (layer === "rally") {
    set({ layer, rally: itemsToRally(items), rallyDirty: true, sel: null });
    return { layer, skipped: 0 };
  }
  const f = itemsToFence(items);
  set({ layer, zones: f.zones, ret: f.ret, fenceDirty: true, sel: null });
  return { layer, skipped: f.skipped };
}

/** Where home is for the fence: where the vehicle says, else the plan's home row. */
export function fenceHome(s: { t: Pick<Telemetry, "has_home" | "home_lat" | "home_lon"> | null; mission: MissionItem[] }): LatLon | null {
  if (s.t?.has_home && (s.t.home_lat || s.t.home_lon)) return { lat: s.t.home_lat, lon: s.t.home_lon };
  const h = s.mission[0];
  return h && (h.x || h.y) ? { lat: h.x, lon: h.y } : null;
}

/** The zones with the circles around home put where home is; those have no centre while it isn't known. */
export function placeZones(zones: FenceZone[], home: LatLon | null): FenceZone[] {
  if (!zones.some((z) => z.home)) return zones;
  return zones.map((z) => (z.home ? { ...z, points: home ? [home] : [] } : z));
}

// ------------------------------------------------------------- geometry

/** Metres east/north of `o`, on a local flat projection (fine for fences). */
function local(o: LatLon, p: LatLon): [number, number] {
  const k = 111_320;
  return [(p.lon - o.lon) * k * Math.cos((o.lat * Math.PI) / 180), (p.lat - o.lat) * k];
}
function fromLocal(o: LatLon, e: number, n: number): LatLon {
  const k = 111_320;
  return {
    lat: o.lat + n / k,
    lon: o.lon + e / (k * Math.cos((o.lat * Math.PI) / 180)),
  };
}

function cross(a: [number, number], b: [number, number], c: [number, number]) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}
function segmentsCross(a: [number, number], b: [number, number], c: [number, number], d: [number, number]) {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** True when two edges of the polygon cross (the autopilot rejects or misreads those). */
export function selfIntersects(points: LatLon[]): boolean {
  const n = points.length;
  if (n < 4) return false;
  const o = points[0];
  const q = points.map((p) => local(o, p));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      // Neighbouring edges share a corner; skip them.
      if (j === i + 1 || (i === 0 && j === n - 1)) continue;
      if (segmentsCross(q[i], q[(i + 1) % n], q[j], q[(j + 1) % n])) return true;
    }
  }
  return false;
}

/** Area in square metres (shoelace on the local projection). */
export function polygonArea(points: LatLon[]): number {
  if (points.length < 3) return 0;
  const o = points[0];
  const q = points.map((p) => local(o, p));
  let s = 0;
  for (let i = 0; i < q.length; i++) {
    const [x1, y1] = q[i];
    const [x2, y2] = q[(i + 1) % q.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}

export function pointInPolygon(p: LatLon, points: LatLon[]): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i];
    const b = points[j];
    if (a.lat > p.lat !== b.lat > p.lat && p.lon < ((b.lon - a.lon) * (p.lat - a.lat)) / (b.lat - a.lat) + a.lon) inside = !inside;
  }
  return inside;
}

export function inZone(p: LatLon, z: FenceZone): boolean {
  if (z.kind === "circle") return !!z.points[0] && distanceM(p.lat, p.lon, z.points[0].lat, z.points[0].lon) <= z.radius;
  return z.points.length >= 3 && pointInPolygon(p, z.points);
}

/** Where a new vertex clicked at `p` belongs: the index to insert at (after the nearest edge). */
export function insertIndex(points: LatLon[], p: LatLon): number {
  if (points.length < 2) return points.length;
  const o = p;
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < points.length; i++) {
    const a = local(o, points[i]);
    const b = local(o, points[(i + 1) % points.length]);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(a[0] * dx + a[1] * dy) / len)) : 0;
    const d = Math.hypot(a[0] + t * dx, a[1] + t * dy);
    if (d < bestD) {
      bestD = d;
      best = i + 1;
    }
  }
  return best;
}

/** A new zone centred on `c`, sized to `span` metres (a quarter of the view works well). */
export function newZone(kind: FenceZone["kind"], inclusion: boolean, c: LatLon, span: number): FenceZone {
  const r = Math.max(10, Math.round(span / 2));
  if (kind === "circle") return { kind, inclusion, points: [c], radius: r };
  const pts = [
    [-r, r],
    [r, r],
    [r, -r],
    [-r, -r],
  ].map(([e, n]) => fromLocal(c, e, n));
  return { kind, inclusion, points: pts, radius: 0 };
}

export type FenceProblem = {
  zone: number;
  key: "fewPoints" | "crossing" | "noRadius";
};

/** What would make the autopilot reject the fence, per zone. */
export function fenceProblems(zones: FenceZone[]): FenceProblem[] {
  const out: FenceProblem[] = [];
  zones.forEach((z, i) => {
    if (z.kind === "circle") {
      if (!(z.radius > 0)) out.push({ zone: i, key: "noRadius" });
    } else if (z.points.length < 3) out.push({ zone: i, key: "fewPoints" });
    else if (selfIntersects(z.points)) out.push({ zone: i, key: "crossing" });
  });
  return out;
}

/**
 * Whether being inside one keep-in zone is enough (their union). It isn't by
 * default: ArduPilot (and PX4 from 1.15) allows only where all keep-in zones
 * overlap. ArduPilot 4.6 and later can be told otherwise with FENCE_OPTIONS bit 1.
 */
export function fenceUnion(firmware: Firmware | null | undefined, fenceOptions: number | undefined): boolean {
  return firmware === "ardupilot" && fenceOptions !== undefined && (fenceOptions & 2) !== 0;
}

/**
 * How `p` breaks the fence, or null: inside a keep-out zone or outside every
 * keep-in zone ("outside"), or inside one keep-in zone but not another while
 * it must be in all of them ("overlap").
 */
export function breachAt(zones: FenceZone[], p: LatLon, union: boolean): "outside" | "overlap" | null {
  if (zones.some((z) => !z.inclusion && inZone(p, z))) return "outside";
  // Nothing to say yet about a circle around a home that isn't known.
  const keepIn = zones.filter((z) => z.inclusion && !(z.home && !z.points[0]));
  const inside = keepIn.filter((z) => inZone(p, z)).length;
  if (keepIn.length && !inside) return "outside";
  return !union && inside < keepIn.length ? "overlap" : null;
}

/** Parts of a leg outside the fence that are shorter than this, or less than half of it over the edge, are left out, m. */
const EDGE_M = 1;

/** Whether the straight way from `a` to `b` breaks the fence (breachAt) anywhere, also between its ends. */
export function legBreaches(zones: FenceZone[], a: LatLon, b: LatLon, union: boolean): boolean {
  // Where the leg crosses an edge, as a share of it: between two of those nothing changes.
  const cuts = [0, 1];
  const [bx, by] = local(a, b);
  const len = Math.hypot(bx, by);
  for (const z of zones) {
    const pts = z.points.map((p) => local(a, p));
    if (z.kind === "circle") {
      if (!pts.length || !len) continue;
      const [cx, cy] = pts[0];
      const mid = (cx * bx + cy * by) / (len * len);
      const half = z.radius ** 2 - (cx - mid * bx) ** 2 - (cy - mid * by) ** 2;
      if (half > 0) cuts.push(mid - Math.sqrt(half) / len, mid + Math.sqrt(half) / len);
      continue;
    }
    pts.forEach(([px, py], i) => {
      const [qx, qy] = pts[(i + 1) % pts.length];
      const det = bx * (qy - py) - by * (qx - px);
      if (!det) return;
      const along = (px * (qy - py) - py * (qx - px)) / det;
      const edge = (px * by - py * bx) / det;
      if (edge >= 0 && edge <= 1) cuts.push(along);
    });
  }
  const at = cuts.filter((t) => t >= 0 && t <= 1).sort((x, y) => x - y);
  return at.some((t, i) => {
    if (!i || (t - at[i - 1]) * len < EDGE_M) return false;
    // On an edge itself it is neither in nor out: look a little to both sides.
    const m = (t + at[i - 1]) / 2;
    const k = EDGE_M / 2 / len;
    return [k, -k].every((s) => breachAt(zones, fromLocal(a, m * bx - s * by, m * by + s * bx), union) !== null);
  });
}

/** How home breaks the fence (breachAt), or null, also when there is no home yet. */
export function homeBreach(zones: FenceZone[], home: LatLon | null, union: boolean) {
  if (!home || (!home.lat && !home.lon)) return null;
  return breachAt(zones, home, union);
}

// ------------------------------------------------------------- store

export type PlanLayer = "mission" | "fence" | "rally";
export type GeoSel = { kind: "zone"; i: number } | { kind: "rally"; i: number } | null;

interface GeoState {
  /** What the Plan view edits: the flight plan, the fence or the rally points. */
  layer: PlanLayer;
  zones: FenceZone[];
  /** Plane fence return point, kept as read so a round trip doesn't lose it. */
  ret: LatLon | null;
  rally: RallyPoint[];
  fenceDirty: boolean;
  rallyDirty: boolean;
  sel: GeoSel;
  set: (p: Partial<GeoState>) => void;
}

export const useGeo = create<GeoState>((set) => ({
  layer: "mission",
  zones: [],
  ret: null,
  rally: [],
  fenceDirty: false,
  rallyDirty: false,
  sel: null,
  set: (p) => set(p),
}));

/** The zones as they are on the map now (see placeZones). */
export function placedZones(): FenceZone[] {
  return placeZones(useGeo.getState().zones, fenceHome(useApp.getState()));
}

/** Calls `cb` when home is set or moves while the fence has a circle around it. */
export function onFenceHome(cb: () => void): () => void {
  const key = (s: Parameters<typeof fenceHome>[0]) => {
    const h = fenceHome(s);
    return h ? `${h.lat},${h.lon}` : "";
  };
  return useApp.subscribe((s, p) => {
    if ((s.t !== p.t || s.mission !== p.mission) && useGeo.getState().zones.some((z) => z.home) && key(s) !== key(p)) cb();
  });
}

/** The vehicle took a fence or rally list. Edits made while it was being sent
 * aren't on the vehicle, so they stay marked as not written. */
export function markWritten(layer: "fence" | "rally", sent: Pick<GeoState, "zones" | "ret" | "rally">) {
  const now = useGeo.getState();
  if (layer === "fence") {
    if (now.zones === sent.zones && now.ret === sent.ret) now.set({ fenceDirty: false });
  } else if (now.rally === sent.rally) now.set({ rallyDirty: false });
}

/** Replace the fence (marked unsaved), e.g. from an import: its return point too, or a plane would go to the old fence's. */
export function loadFence(zones: FenceZone[], ret: LatLon | null) {
  useGeo.getState().set({ zones, ret, fenceDirty: true, sel: null });
}

/** Replace the rally points (marked unsaved), e.g. from an import. */
export function loadRally(points: RallyPoint[]) {
  useGeo.getState().set({ rally: points, rallyDirty: true, sel: null });
}

export function updateZone(i: number, next: FenceZone | null) {
  const s = useGeo.getState();
  const kept = next?.home ? { ...next, points: [] } : next;
  const zones = kept ? s.zones.map((z, j) => (j === i ? kept : z)) : s.zones.filter((_, j) => j !== i);
  // The return point belongs to the fence: it goes with the last zone, and not over to the next fence drawn.
  s.set({ zones, fenceDirty: true, ...(zones.length ? {} : { ret: null }), ...(next ? {} : { sel: null }) });
}

export function updateRally(i: number, next: RallyPoint | null) {
  const s = useGeo.getState();
  const rally = next ? s.rally.map((r, j) => (j === i ? next : r)) : s.rally.filter((_, j) => j !== i);
  s.set({ rally, rallyDirty: true, ...(next ? {} : { sel: null }) });
}

/**
 * The Delete key while the fence or the rally points are open: the picked zone
 * or point goes. False while the mission is open: the key is for its rows.
 */
export function deletePickedGeo(): boolean {
  const { layer, sel } = useGeo.getState();
  if (layer === "mission") return false;
  if (sel?.kind === "zone" && layer === "fence") updateZone(sel.i, null);
  else if (sel?.kind === "rally" && layer === "rally") updateRally(sel.i, null);
  return true;
}

/** A new vehicle: drop what was read from the last one, unless it has unsaved edits. */
export function resetGeoForVehicle() {
  const s = useGeo.getState();
  s.set({
    ...(s.fenceDirty ? {} : { zones: [], ret: null }),
    ...(s.rallyDirty ? {} : { rally: [] }),
    sel: null,
  });
}

/** Where the Plan map is looking, for placing new zones. Set by the map layer. */
let viewOf: () => { center: LatLon; span: number } = () => ({
  center: { lat: 0, lon: 0 },
  span: 200,
});
export function setPlanView(fn: typeof viewOf) {
  viewOf = fn;
}
/** The function that says what the Plan map shows (to put back after another map borrowed it). */
export function planViewFn() {
  return viewOf;
}

export function planView() {
  return viewOf();
}

/**
 * A click on the Plan map (2D or 3D) while the fence or rally list is open:
 * adds a rally point, or a corner to the selected polygon on its nearest edge.
 * True when the click was used.
 */
export function geoClickAt(lat: number, lon: number): boolean {
  const g = useGeo.getState();
  if (g.layer === "rally") {
    const alt = useApp.getState().settings.defaultWpAlt;
    g.set({ rally: [...g.rally, { lat, lon, alt }], rallyDirty: true, sel: { kind: "rally", i: g.rally.length } });
    return true;
  }
  if (g.layer === "fence") {
    const z = g.sel?.kind === "zone" ? g.zones[g.sel.i] : undefined;
    if (z?.kind === "polygon") {
      const p = { lat, lon };
      const next = [...z.points];
      next.splice(insertIndex(z.points, p), 0, p);
      updateZone(g.sel!.i, { ...z, points: next });
    } else if (g.sel) g.set({ sel: null });
    return true;
  }
  return false;
}
