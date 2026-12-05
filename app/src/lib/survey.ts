// Survey patterns for the Plan view: a polygon grid ("lawnmower"), a corridor
// along a polyline and a structure scan around a circle. Everything is worked
// out in a local flat-earth frame (metres east/north of the shape), which is
// accurate to well under a metre over a few kilometres, then turned into plain
// mission items. The items each vehicle gets come from `surveyVehicle`, which
// reads the core's vehicle kind and refuses vehicles it can't be sure about.
import type { MissionItem, VehicleProfile } from "./core";
import { CMD, FRAME_MISSION, FRAME_RELATIVE } from "./mission";

export interface LatLon {
  lat: number;
  lon: number;
}

export type SurveyKind = "grid" | "corridor" | "structure";

// ------------------------------------------------------------------ cameras

export interface Camera {
  id: string;
  name: string;
  /** Sensor size, mm. */
  sensorW: number;
  sensorH: number;
  /** Image size, px. */
  imageW: number;
  imageH: number;
  /** Lens focal length, mm. */
  focal: number;
  /** Shortest time between two pictures, s (caps the survey speed). */
  minInterval: number;
}

/** Published sensor specs. "custom" keeps whatever the user typed. */
export const CAMERAS: Camera[] = [
  { id: "p4p", name: "DJI Phantom 4 Pro / Pro V2", sensorW: 13.2, sensorH: 8.8, imageW: 5472, imageH: 3648, focal: 8.8, minInterval: 2 },
  { id: "m3e", name: "DJI Mavic 3 Enterprise", sensorW: 17.3, sensorH: 13.0, imageW: 5280, imageH: 3956, focal: 12.29, minInterval: 0.7 },
  { id: "p1-35", name: "DJI Zenmuse P1, 35 mm", sensorW: 35.9, sensorH: 24.0, imageW: 8192, imageH: 5460, focal: 35, minInterval: 0.7 },
  { id: "a6000-16", name: "Sony a6000, 16 mm", sensorW: 23.5, sensorH: 15.6, imageW: 6000, imageH: 4000, focal: 16, minInterval: 1 },
  { id: "a6000-20", name: "Sony a6000, 20 mm", sensorW: 23.5, sensorH: 15.6, imageW: 6000, imageH: 4000, focal: 20, minInterval: 1 },
  { id: "rx1r2", name: "Sony RX1R II", sensorW: 35.9, sensorH: 24.0, imageW: 7952, imageH: 5304, focal: 35, minInterval: 1.5 },
  { id: "s100", name: "Canon S100", sensorW: 7.44, sensorH: 5.58, imageW: 4000, imageH: 3000, focal: 5.2, minInterval: 2 },
  { id: "rededge-mx", name: "MicaSense RedEdge-MX", sensorW: 4.8, sensorH: 3.6, imageW: 1280, imageH: 960, focal: 5.4, minInterval: 1 },
  { id: "rpi-v2", name: "Raspberry Pi Camera v2", sensorW: 3.68, sensorH: 2.76, imageW: 3280, imageH: 2464, focal: 3.04, minInterval: 1 },
  { id: "rpi-v3", name: "Raspberry Pi Camera Module 3", sensorW: 6.45, sensorH: 3.63, imageW: 4608, imageH: 2592, focal: 4.74, minInterval: 1 },
];

export function cameraById(id: string): Camera | undefined {
  return CAMERAS.find((c) => c.id === id);
}

// ------------------------------------------------------------------ vehicles

/** How a survey is flown. Only these get survey items; anything else is refused. */
export type SurveyFamily = "multirotor" | "plane" | "ground";

export interface SurveyVehicle {
  firmware: "ardupilot" | "px4";
  family: SurveyFamily;
  /** VTOL plane: takes off and lands vertically. null while unknown (parameters not loaded). */
  vtol: boolean | null;
}

/**
 * The survey vehicle for the core's vehicle kind, or null when we can't be
 * sure what the items would do (generic firmware, subs, unknown types).
 */
export function surveyVehicle(kind: VehicleProfile["kind"] | null | undefined): SurveyVehicle | null {
  if (!kind || (kind.firmware !== "ardupilot" && kind.firmware !== "px4")) return null;
  const vtol = kind.vtol === "yes" ? true : kind.vtol === "no" ? false : null;
  switch (kind.class) {
    case "copter":
      return { firmware: kind.firmware, family: "multirotor", vtol: false };
    case "plane":
      return { firmware: kind.firmware, family: "plane", vtol };
    case "rover":
    case "boat":
      return { firmware: kind.firmware, family: "ground", vtol: false };
    default:
      return null;
  }
}

/** Vehicles the user can plan for while none is connected. */
export const PLAN_VEHICLES: { id: string; v: SurveyVehicle }[] = [
  { id: "ap-copter", v: { firmware: "ardupilot", family: "multirotor", vtol: false } },
  { id: "ap-plane", v: { firmware: "ardupilot", family: "plane", vtol: false } },
  { id: "ap-quadplane", v: { firmware: "ardupilot", family: "plane", vtol: true } },
  { id: "ap-rover", v: { firmware: "ardupilot", family: "ground", vtol: false } },
  { id: "px4-copter", v: { firmware: "px4", family: "multirotor", vtol: false } },
  { id: "px4-plane", v: { firmware: "px4", family: "plane", vtol: false } },
  { id: "px4-vtol", v: { firmware: "px4", family: "plane", vtol: true } },
  { id: "px4-rover", v: { firmware: "px4", family: "ground", vtol: false } },
];

export function planVehicleId(v: SurveyVehicle): string {
  return PLAN_VEHICLES.find((p) => p.v.firmware === v.firmware && p.v.family === v.family && p.v.vtol === v.vtol)?.id ?? "";
}

/** Which survey kinds a vehicle can fly. A structure scan needs a vehicle that hovers and turns on the spot. */
export function kindsFor(v: SurveyVehicle): SurveyKind[] {
  return v.family === "multirotor" ? ["grid", "corridor", "structure"] : ["grid", "corridor"];
}

/** Altitude frames a vehicle's survey can use. PX4 missions have no terrain frame. */
export function framesFor(v: SurveyVehicle): number[] {
  return v.firmware === "ardupilot" && v.family !== "ground" ? [FRAME_RELATIVE, FRAME_TERRAIN] : [FRAME_RELATIVE];
}

export const FRAME_TERRAIN = 10;

// ------------------------------------------------------------------ settings

export interface SurveySettings {
  /** Camera (preset id or "custom") and its specs. */
  cameraId: string;
  camera: Omit<Camera, "id" | "name">;
  /** Lanes and spacing from the camera, or typed in by hand. */
  useCamera: boolean;
  /** Long side of the image along the flight path. */
  portrait: boolean;
  /** Overlap along the flight path and between lanes, %. */
  frontlap: number;
  sidelap: number;
  /** Altitude above home (or terrain), m. */
  alt: number;
  /** Altitude frame for the items (3 relative, 10 terrain). */
  frame: number;
  /** Manual spacing: between lanes and between pictures, m. */
  laneSpacing: number;
  triggerDist: number;
  /** Lane direction, degrees from north (grid). */
  angle: number;
  /** Fly the grid a second time at right angles. */
  crosshatch: boolean;
  /** Straight run before and after each lane, m (planes need room to turn). */
  turnaround: number;
  /** Cruise speed, m/s. */
  speed: number;
  /** Slow down so the camera can keep up (min interval). */
  autoSpeed: boolean;
  /** Camera commands: trigger by distance, or none (e.g. video). */
  trigger: boolean;
  /** Keep the camera on in the turns too (one start, one stop). */
  triggerInTurns: boolean;
  /** Corridor width, m. */
  width: number;
  /** Structure scan: distance from the structure's face, m; lowest and highest layer, m. */
  standoff: number;
  bottomAlt: number;
  topAlt: number;
  /** Add a takeoff before and a return after when the mission has none. */
  takeoffReturn: boolean;
}

export const SURVEY_DEFAULTS: SurveySettings = {
  cameraId: "p4p",
  camera: { sensorW: 13.2, sensorH: 8.8, imageW: 5472, imageH: 3648, focal: 8.8, minInterval: 2 },
  useCamera: true,
  portrait: false,
  frontlap: 75,
  sidelap: 65,
  alt: 80,
  frame: FRAME_RELATIVE,
  laneSpacing: 20,
  triggerDist: 10,
  angle: 0,
  crosshatch: false,
  turnaround: 0,
  speed: 8,
  autoSpeed: true,
  trigger: true,
  triggerInTurns: false,
  width: 60,
  standoff: 10,
  bottomAlt: 5,
  topAlt: 30,
  takeoffReturn: true,
};

/** Defaults that differ per vehicle, applied when the vehicle changes. */
export function vehicleDefaults(v: SurveyVehicle): Partial<SurveySettings> {
  if (v.family === "plane") return { turnaround: 60, speed: 18 };
  if (v.family === "ground") return { turnaround: 0, speed: 2, useCamera: false };
  return { turnaround: 0, speed: 8 };
}

// ------------------------------------------------------------------ camera maths

export interface CameraGeometry {
  /** Ground sample distance, cm/px. */
  gsd: number;
  /** Image footprint across and along the flight path, m. */
  across: number;
  along: number;
}

/** Footprint of a picture taken `dist` m from the surface (altitude, or standoff for a facade). */
export function cameraGeometry(c: SurveySettings["camera"], dist: number, portrait: boolean): CameraGeometry {
  const f = c.focal > 0 ? c.focal : 1;
  const w = (c.sensorW * dist) / f;
  const h = (c.sensorH * dist) / f;
  const gsd = c.imageW > 0 ? ((c.sensorW * dist * 100) / (f * c.imageW)) : 0;
  return portrait ? { gsd, across: h, along: w } : { gsd, across: w, along: h };
}

/** The altitude that gives a ground sample distance of `gsd` cm/px. */
export function altForGsd(c: SurveySettings["camera"], gsd: number): number {
  if (c.sensorW <= 0) return 0;
  return (gsd * c.focal * c.imageW) / (c.sensorW * 100);
}

/** Lane spacing and picture spacing in metres, from the camera or as typed. */
export function spacing(s: SurveySettings, dist = s.alt, facade = false): { lane: number; trigger: number; geo: CameraGeometry | null } {
  if (!s.useCamera) return { lane: Math.max(0.5, s.laneSpacing), trigger: Math.max(0.5, s.triggerDist), geo: null };
  // Looking down, a landscape picture's long side lies across the lanes; looking
  // at a facade from a ring, it lies along the ring and the layers stack on its short side.
  const geo = cameraGeometry(s.camera, Math.max(0.5, dist), facade ? !s.portrait : s.portrait);
  const lane = Math.max(0.5, geo.across * (1 - clamp(s.sidelap, 0, 95) / 100));
  const trigger = Math.max(0.5, geo.along * (1 - clamp(s.frontlap, 0, 95) / 100));
  return { lane, trigger, geo };
}

// ------------------------------------------------------------------ local frame

interface XY {
  x: number;
  y: number;
}

const R = 6371000;
const rad = (d: number) => (d * Math.PI) / 180;

/** Flat-earth projection around `o`: x east, y north, metres. */
export function frameAt(o: LatLon) {
  const k = Math.cos(rad(o.lat));
  return {
    to: (p: LatLon): XY => ({ x: rad(p.lon - o.lon) * R * k, y: rad(p.lat - o.lat) * R }),
    from: (p: XY): LatLon => ({ lat: o.lat + (p.y / R) * (180 / Math.PI), lon: o.lon + (p.x / (R * k)) * (180 / Math.PI) }),
  };
}

function centroid(pts: LatLon[]): LatLon {
  let lat = 0;
  let lon = 0;
  for (const p of pts) {
    lat += p.lat;
    lon += p.lon;
  }
  return { lat: lat / pts.length, lon: lon / pts.length };
}

/** Area of a polygon, m². */
export function polygonArea(pts: LatLon[]): number {
  if (pts.length < 3) return 0;
  const f = frameAt(centroid(pts));
  const q = pts.map(f.to);
  let a = 0;
  for (let i = 0; i < q.length; i++) {
    const j = (i + 1) % q.length;
    a += q[i].x * q[j].y - q[j].x * q[i].y;
  }
  return Math.abs(a) / 2;
}

/** Bearing of the polygon's longest edge, degrees 0..180: lanes along it need the fewest turns. */
export function longestEdgeAngle(pts: LatLon[]): number {
  if (pts.length < 2) return 0;
  const f = frameAt(centroid(pts));
  const q = pts.map(f.to);
  let best = 0;
  let ang = 0;
  for (let i = 0; i < q.length; i++) {
    const a = q[i];
    const b = q[(i + 1) % q.length];
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    if (d > best) {
      best = d;
      ang = (Math.atan2(b.x - a.x, b.y - a.y) * 180) / Math.PI;
    }
  }
  return Math.round(((ang % 180) + 180) % 180);
}

// ------------------------------------------------------------------ patterns

/** One straight run with the camera on: from `a` to `b`. Lead-in/out are added around it. */
export interface Lane {
  a: LatLon;
  b: LatLon;
}

/** A pass the vehicle flies with the camera on, as a list of points (a lane is 2, a ring or corridor bend more). */
export interface Pass {
  pts: LatLon[];
  /** Altitude for this pass (structure layers); undefined: the survey altitude. */
  alt?: number;
  /** Before/after points for the turnaround (not photographed). */
  leadIn?: LatLon;
  leadOut?: LatLon;
}

export interface Pattern {
  passes: Pass[];
  /** Point the camera looks at (structure scan), with the layer altitudes. */
  roi?: LatLon;
}

/** Lanes across a polygon at `angle` (degrees from north), `lane` m apart. */
export function gridPasses(poly: LatLon[], angle: number, lane: number, turnaround: number): Pass[][] {
  if (poly.length < 3 || lane <= 0) return [];
  const o = centroid(poly);
  const f = frameAt(o);
  const q = poly.map(f.to);
  const a = rad(angle);
  // u along the lanes, v across them.
  const d = { x: Math.sin(a), y: Math.cos(a) };
  const n = { x: Math.cos(a), y: -Math.sin(a) };
  const uv = q.map((p) => ({ u: p.x * d.x + p.y * d.y, v: p.x * n.x + p.y * n.y }));
  let vmin = Infinity;
  let vmax = -Infinity;
  for (const p of uv) {
    vmin = Math.min(vmin, p.v);
    vmax = Math.max(vmax, p.v);
  }
  const width = vmax - vmin;
  const count = Math.max(1, Math.ceil(width / lane - 0.01));
  // Centre the lanes in the polygon's width (half a spacing in from each edge).
  const first = vmin + (width - (count - 1) * lane) / 2;
  const back = (u: number, v: number): LatLon => f.from({ x: u * d.x + v * n.x, y: u * d.y + v * n.y });
  const lines: Pass[][] = [];
  const MAX_LANES = 2000;
  for (let k = 0; k < Math.min(count, MAX_LANES); k++) {
    const v = first + k * lane;
    const us: number[] = [];
    for (let i = 0; i < uv.length; i++) {
      const p = uv[i];
      const r = uv[(i + 1) % uv.length];
      if (p.v === r.v) continue;
      const lo = Math.min(p.v, r.v);
      const hi = Math.max(p.v, r.v);
      if (v < lo || v >= hi) continue;
      us.push(p.u + ((v - p.v) / (r.v - p.v)) * (r.u - p.u));
    }
    us.sort((x, y) => x - y);
    const segs: Pass[] = [];
    for (let i = 0; i + 1 < us.length; i += 2) {
      if (us[i + 1] - us[i] < 0.1) continue;
      segs.push({
        pts: [back(us[i], v), back(us[i + 1], v)],
        leadIn: turnaround > 0 ? back(us[i] - turnaround, v) : undefined,
        leadOut: turnaround > 0 ? back(us[i + 1] + turnaround, v) : undefined,
      });
    }
    if (segs.length) lines.push(segs);
  }
  return lines;
}

/** Reverse a pass (fly it the other way). */
function flip(p: Pass): Pass {
  return { ...p, pts: [...p.pts].reverse(), leadIn: p.leadOut, leadOut: p.leadIn };
}

/** Fly lanes back and forth. With several pieces on one line (concave shapes), the pieces go in flight order. */
function boustrophedon(lines: Pass[][], reverseOrder: boolean, firstForward: boolean): Pass[] {
  const ordered = reverseOrder ? [...lines].reverse() : lines;
  const out: Pass[] = [];
  ordered.forEach((segs, i) => {
    const fwd = (i % 2 === 0) === firstForward;
    const s = fwd ? segs : [...segs].reverse().map(flip);
    out.push(...s);
  });
  return out;
}

const startOf = (p: Pass) => p.leadIn ?? p.pts[0];
const endOf = (p: Pass) => p.leadOut ?? p.pts[p.pts.length - 1];

/** Of the four ways to fly a set of lanes, the one that starts nearest `from`. */
function nearestStart(lines: Pass[][], from: LatLon | null): Pass[] {
  if (!lines.length) return [];
  let best: Pass[] = boustrophedon(lines, false, true);
  if (!from) return best;
  let bestD = Infinity;
  for (const rev of [false, true]) {
    for (const fwd of [true, false]) {
      const p = boustrophedon(lines, rev, fwd);
      const d = flatDist(from, startOf(p[0]));
      if (d < bestD - 1e-6) {
        bestD = d;
        best = p;
      }
    }
  }
  return best;
}

/** Corridor: lanes parallel to a polyline, `width` m wide in total. */
export function corridorPasses(line: LatLon[], width: number, lane: number, turnaround: number): Pass[][] {
  if (line.length < 2 || lane <= 0) return [];
  const f = frameAt(centroid(line));
  const q = line.map(f.to);
  // Drop repeated points: they have no direction.
  const pts = q.filter((p, i) => i === 0 || Math.hypot(p.x - q[i - 1].x, p.y - q[i - 1].y) > 0.01);
  if (pts.length < 2) return [];
  const count = Math.max(1, Math.ceil(Math.max(0, width) / lane - 0.01));
  const segN = (i: number) => {
    const a = pts[i];
    const b = pts[i + 1];
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    return { x: (b.y - a.y) / l, y: -(b.x - a.x) / l, dx: (b.x - a.x) / l, dy: (b.y - a.y) / l };
  };
  const out: Pass[][] = [];
  for (let k = 0; k < count; k++) {
    const off = (k - (count - 1) / 2) * lane;
    const shifted: XY[] = pts.map((p, i) => {
      // Miter join: the offset direction halfway between the two segments' normals.
      const n1 = segN(Math.max(0, i - 1));
      const n2 = segN(Math.min(pts.length - 2, i));
      let mx = n1.x + n2.x;
      let my = n1.y + n2.y;
      const ml = Math.hypot(mx, my);
      if (ml < 1e-6) {
        mx = n2.x;
        my = n2.y;
      } else {
        mx /= ml;
        my /= ml;
      }
      const cos = mx * n2.x + my * n2.y;
      const scale = off / Math.max(0.25, cos); // cap sharp corners at 4x
      return { x: p.x + mx * scale, y: p.y + my * scale };
    });
    const s0 = segN(0);
    const s1 = segN(pts.length - 2);
    const a = shifted[0];
    const b = shifted[shifted.length - 1];
    out.push([
      {
        pts: shifted.map(f.from),
        leadIn: turnaround > 0 ? f.from({ x: a.x - s0.dx * turnaround, y: a.y - s0.dy * turnaround }) : undefined,
        leadOut: turnaround > 0 ? f.from({ x: b.x + s1.dx * turnaround, y: b.y + s1.dy * turnaround }) : undefined,
      },
    ]);
  }
  return out;
}

/** Layer altitudes from `bottom` to `top`, at most `step` m apart, top included. */
export function layerAlts(bottom: number, top: number, step: number): number[] {
  const lo = Math.min(bottom, top);
  const hi = Math.max(bottom, top);
  if (step <= 0 || hi - lo < 0.01) return [lo];
  const n = Math.min(200, Math.ceil((hi - lo) / step - 1e-9));
  return Array.from({ length: n + 1 }, (_, i) => +(lo + ((hi - lo) * i) / Math.max(1, n)).toFixed(2));
}

/**
 * Structure scan: rings around a circular footprint (`radius` m) at
 * `standoff` m from its face, one per layer, starting on the side facing
 * `from` so the way in never crosses the structure.
 */
export function structurePasses(center: LatLon, radius: number, standoff: number, alts: number[], from: LatLon | null): Pass[] {
  const ringR = Math.max(1, radius + Math.max(1, standoff));
  const f = frameAt(center);
  // Enough points that the straight legs stay within 0.5 m of the circle.
  const n = clamp(Math.ceil(Math.PI / Math.acos(Math.max(-1, 1 - 0.5 / ringR))), 8, 72);
  let start = 0;
  if (from) {
    const p = f.to(from);
    if (Math.hypot(p.x, p.y) > 0.5) start = Math.atan2(p.x, p.y);
  }
  const ring: LatLon[] = [];
  for (let i = 0; i <= n; i++) {
    const a = start + (2 * Math.PI * i) / n;
    ring.push(f.from({ x: ringR * Math.sin(a), y: ringR * Math.cos(a) }));
  }
  return alts.map((alt) => ({ pts: ring, alt }));
}

// ------------------------------------------------------------------ the survey

export interface SurveyShape {
  kind: SurveyKind;
  /** Polygon (grid) or polyline (corridor). */
  pts: LatLon[];
  /** Structure scan: centre and footprint radius, m. */
  center: LatLon;
  radius: number;
}

export interface SurveyStats {
  /** Area covered, m² (corridor: length × width; structure: facade). */
  area: number;
  /** Flight length, m. */
  distance: number;
  /** Seconds, including turns. */
  time: number;
  photos: number;
  lanes: number;
  /** Speed the survey flies at, m/s (auto speed may lower it). */
  speed: number;
  laneSpacing: number;
  triggerDist: number;
  geo: CameraGeometry | null;
  /** Structure scan layers. */
  layers: number;
}

export interface SurveyPlan {
  passes: Pass[];
  roi?: LatLon;
  stats: SurveyStats;
}

/** Work out the passes and stats for a survey. `from` is where the vehicle is before it (home or the previous waypoint). */
export function planSurvey(shape: SurveyShape, s: SurveySettings, from: LatLon | null): SurveyPlan {
  const structure = shape.kind === "structure";
  const sp = structure ? spacing(s, Math.max(1, s.standoff), true) : spacing(s, s.alt);
  let passes: Pass[] = [];
  let roi: LatLon | undefined;
  let area = 0;
  let layers = 0;
  if (shape.kind === "grid") {
    area = polygonArea(shape.pts);
    passes = nearestStart(gridPasses(shape.pts, s.angle, sp.lane, s.turnaround), from);
    if (s.crosshatch && passes.length) {
      const last = endOf(passes[passes.length - 1]);
      passes = passes.concat(nearestStart(gridPasses(shape.pts, s.angle + 90, sp.lane, s.turnaround), last));
    }
  } else if (shape.kind === "corridor") {
    passes = nearestStart(corridorPasses(shape.pts, s.width, sp.lane, s.turnaround), from);
    area = lineLength(shape.pts) * Math.max(0, s.width);
  } else {
    // Facade layers: the picture height on the face, with the sidelap.
    const alts = layerAlts(s.bottomAlt, s.topAlt, sp.lane);
    layers = alts.length;
    passes = structurePasses(shape.center, shape.radius, s.standoff, alts, from);
    roi = shape.center;
    area = 2 * Math.PI * Math.max(0.5, shape.radius) * Math.abs(s.topAlt - s.bottomAlt);
  }
  let distance = 0;
  let photos = 0;
  let prev: LatLon | null = null;
  for (const p of passes) {
    const seq = [p.leadIn, ...p.pts, p.leadOut].filter((x): x is LatLon => !!x);
    for (const q of seq) {
      if (prev) distance += flatDist(prev, q);
      prev = q;
    }
    photos += Math.floor(lineLength(p.pts) / sp.trigger) + 1;
  }
  const limit = s.useCamera && s.autoSpeed && s.camera.minInterval > 0 ? sp.trigger / s.camera.minInterval : Infinity;
  const speed = Math.max(0.1, Math.min(s.speed > 0 ? s.speed : 5, limit));
  // Each lane end costs a stop and turn on a multirotor; planes turn while flying (lead-in covers it).
  const ends = passes.length;
  const climb = structure ? Math.abs(s.topAlt - s.bottomAlt) / 2.5 : 0;
  const time = distance / speed + ends * 4 + climb;
  return {
    passes,
    roi,
    stats: {
      area,
      distance,
      time,
      photos: s.trigger ? photos : 0,
      lanes: structure ? 0 : passes.length,
      speed,
      laneSpacing: sp.lane,
      triggerDist: sp.trigger,
      geo: sp.geo,
      layers,
    },
  };
}

// ------------------------------------------------------------------ mission items

const CMD_DO_SET_CAM_TRIGG_DIST = 206;
const CMD_DO_SET_ROI_LOCATION = 195;
const CMD_DO_SET_ROI_NONE = 197;
const CMD_NAV_VTOL_TAKEOFF = 84;

function item(command: number, frame: number, p: [number, number, number, number], x = 0, y = 0, z = 0): MissionItem {
  return { seq: 0, frame, command, autocontinue: true, param1: p[0], param2: p[1], param3: p[2], param4: p[3], x, y, z };
}

export interface ItemOptions {
  /** Prepend a takeoff (the mission has none yet). */
  takeoff: boolean;
  /** Append a return to launch. */
  rtl: boolean;
}

/** Why a vehicle can't get a takeoff item, or null when it can. */
export function takeoffProblem(v: SurveyVehicle): "ground" | "vtolUnknown" | null {
  if (v.family === "ground") return "ground";
  if (v.family === "plane" && v.vtol === null) return "vtolUnknown";
  return null;
}

/**
 * Mission items for a planned survey, for this vehicle:
 * - DO_CHANGE_SPEED: airspeed (type 0) on planes, ground speed (type 1) otherwise.
 * - DO_SET_CAM_TRIGG_DIST on at the start of each lane and off (0) at its end,
 *   or once around the whole survey when the camera stays on in the turns.
 * - Structure scans point the vehicle (or gimbal) at the centre with
 *   DO_SET_ROI_LOCATION at each layer's height, and DO_SET_ROI_NONE after.
 * - Ground vehicles get altitude 0; PX4 never gets the terrain frame.
 * - Takeoff: NAV_TAKEOFF, or NAV_VTOL_TAKEOFF on a VTOL plane; a plane whose
 *   VTOL setting isn't known yet gets none (we don't guess runway vs vertical).
 */
export function surveyItems(plan: SurveyPlan, s: SurveySettings, v: SurveyVehicle, opt: ItemOptions): MissionItem[] {
  const out: MissionItem[] = [];
  const ground = v.family === "ground";
  const frame = framesFor(v).includes(s.frame) ? s.frame : FRAME_RELATIVE;
  const altOf = (p: Pass) => (ground ? 0 : (p.alt ?? s.alt));
  const firstAlt = plan.passes.length ? altOf(plan.passes[0]) : s.alt;
  if (opt.takeoff && !takeoffProblem(v)) {
    const vtol = v.family === "plane" && v.vtol === true;
    // ArduPlane and PX4 fixed-wing read param1 as the takeoff pitch.
    const pitch = v.family === "plane" && !vtol ? 15 : 0;
    out.push(item(vtol ? CMD_NAV_VTOL_TAKEOFF : CMD.NAV_TAKEOFF, frame, [pitch, 0, 0, 0], 0, 0, Math.max(5, Math.min(firstAlt, 40))));
  }
  const speedType = v.family === "plane" ? 0 : 1;
  out.push(item(CMD.DO_CHANGE_SPEED, FRAME_MISSION, [speedType, +plan.stats.speed.toFixed(2), -1, 0]));
  const trig = (d: number, now: 0 | 1) => item(CMD_DO_SET_CAM_TRIGG_DIST, FRAME_MISSION, [+d.toFixed(2), 0, now, 0]);
  const wp = (p: LatLon, z: number) => item(CMD.NAV_WAYPOINT, frame, [0, 0, 0, 0], p.lat, p.lon, z);
  const perLane = s.trigger && !s.triggerInTurns;
  let roiAlt: number | null = null;
  plan.passes.forEach((p, i) => {
    const z = altOf(p);
    if (plan.roi && roiAlt !== z) {
      out.push(item(CMD_DO_SET_ROI_LOCATION, frame, [0, 0, 0, 0], plan.roi.lat, plan.roi.lon, z));
      roiAlt = z;
    }
    if (p.leadIn) out.push(wp(p.leadIn, z));
    out.push(wp(p.pts[0], z));
    if (s.trigger && (perLane || i === 0)) out.push(trig(plan.stats.triggerDist, 1));
    for (const q of p.pts.slice(1)) out.push(wp(q, z));
    if (s.trigger && (perLane || i === plan.passes.length - 1)) out.push(trig(0, 0));
    if (p.leadOut) out.push(wp(p.leadOut, z));
  });
  if (plan.roi) out.push(item(CMD_DO_SET_ROI_NONE, FRAME_MISSION, [0, 0, 0, 0]));
  if (opt.rtl) out.push(item(CMD.NAV_RETURN_TO_LAUNCH, FRAME_MISSION, [0, 0, 0, 0]));
  return out;
}

// ------------------------------------------------------------------ shapes

/** A starting shape for a new survey around `c`, sized to `size` m. */
export function defaultShape(kind: SurveyKind, c: LatLon, size: number): SurveyShape {
  const f = frameAt(c);
  const h = size / 2;
  const square = [
    { x: -h, y: h * 0.7 },
    { x: h, y: h * 0.7 },
    { x: h, y: -h * 0.7 },
    { x: -h, y: -h * 0.7 },
  ].map(f.from);
  const line = [{ x: -h, y: -h * 0.4 }, { x: 0, y: h * 0.2 }, { x: h, y: h * 0.1 }].map(f.from);
  return { kind, pts: kind === "corridor" ? line : square, center: c, radius: Math.max(3, Math.round(size / 20)) };
}

// ------------------------------------------------------------------ helpers

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

function flatDist(a: LatLon, b: LatLon): number {
  const k = Math.cos(rad((a.lat + b.lat) / 2));
  return Math.hypot(rad(b.lat - a.lat) * R, rad(b.lon - a.lon) * R * k);
}

export function lineLength(pts: LatLon[]): number {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += flatDist(pts[i - 1], pts[i]);
  return d;
}
