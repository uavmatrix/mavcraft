// Airports and airspace on the map, and the Plan check for missions that enter
// airspace: settings, types from the core, colours, and the pure mission check.
// The data comes from the core (lib/airspaceData.ts); the map layer is
// components/airspaceLayer.ts.
import { create } from "zustand";
import { definePrefs } from "./prefs";
import type { MissionItem } from "./core";
import { distanceM } from "./geo";
import { CMD, FRAME_GLOBAL, isLanding, isNavWithPosition, isRoutePoint, jumpLegs, keepsHeight } from "./mission";
import { rallyOverHome, returnHeight } from "./returnTo";
import { levelLanding, type ReturnFlight } from "./terrainProfile";

export type Category = "prohibited" | "restricted" | "danger" | "controlled" | "other";
export const CATEGORIES: Category[] = ["prohibited", "restricted", "danger", "controlled", "other"];

export interface Limit {
  /** Metres from `datum`; a flight level is its pressure altitude in metres. */
  m: number;
  datum: "gnd" | "msl" | "std";
  /** As published: "GND", "2500 ft", "1000 ft AGL", "FL95". */
  text: string;
}

export interface Airspace {
  id: string;
  name: string;
  kind: string;
  class: string | null;
  category: Category;
  lower: Limit;
  upper: Limit;
  /** `[lat, lon]` rings: the outline, then any holes. */
  rings: [number, number][][];
  /** `[south, west, north, east]`. */
  bbox: [number, number, number, number];
  source: string;
}

export interface Airport {
  ident: string;
  name: string;
  kind: "large" | "medium" | "small" | "heliport" | "seaplane";
  lat: number;
  lon: number;
  elev_m: number | null;
  iata: string;
  country: string;
}

export interface AirspacePrefs {
  /** Airspace outlines on the map. */
  show: boolean;
  prohibited: boolean;
  restricted: boolean;
  danger: boolean;
  controlled: boolean;
  other: boolean;
  /** Hide airspace whose floor is above this many metres (0: show all). */
  maxFloorM: number;
  /** Fill opacity, 0..0.5. */
  fill: number;
  airports: boolean;
  heliports: boolean;
  /** A ring this many km around each airport (0: none), for drone rules. */
  ringKm: number;
  /** The Plan view warns when the mission enters shown airspace. */
  planCheck: boolean;
  /** Fetch openAIP areas as the map shows them (needs the key). */
  autoFetch: boolean;
}

export const AIRSPACE_DEFAULTS: AirspacePrefs = {
  show: true,
  prohibited: true,
  restricted: true,
  danger: true,
  controlled: true,
  other: false,
  maxFloorM: 1500,
  fill: 0.12,
  airports: true,
  heliports: false,
  ringKm: 0,
  planCheck: true,
  autoFetch: true,
};

export const useAirspacePrefs = definePrefs<AirspacePrefs>("airspace", AIRSPACE_DEFAULTS);

export const FLOOR_CHOICES = [150, 600, 1500, 3000, 0];
export const RING_CHOICES = [0, 3, 5, 8];

export const COLORS: Record<Category, string> = {
  prohibited: "#dc2626",
  restricted: "#f43f5e",
  danger: "#f59e0b",
  controlled: "#60a5fa",
  other: "#a1a1aa",
};
export const AIRPORT_COLOR = "#c084fc";

/** Whether `a` is shown with these settings. */
export function shown(a: Airspace, p: AirspacePrefs): boolean {
  if (!p[a.category]) return false;
  return !p.maxFloorM || a.lower.m <= p.maxFloorM;
}

/** Whether two answers for the same id are the same area, drawn the same way. */
export function sameAirspace(a: Airspace, b: Airspace): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** "R · EN R102 OSLO" style title. */
export function airspaceTitle(a: Airspace): string {
  const k = a.class && a.kind === "OTHER" ? `Class ${a.class}` : a.class ? `${a.kind} ${a.class}` : a.kind;
  return a.name ? `${k} · ${a.name}` : k;
}

/** "GND – FL95". */
export function limitsText(a: Airspace): string {
  return `${a.lower.text} – ${a.upper.text}`;
}

/** Lowest airport rank to list at a zoom: large only far out, everything close in. */
export function airportRankFor(zoom: number): number {
  return zoom < 7 ? 3 : zoom < 9 ? 2 : zoom < 10 ? 1 : 0;
}

export function pointInRing(lat: number, lon: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [yi, xi] = ring[i];
    const [yj, xj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function contains(a: Airspace, lat: number, lon: number): boolean {
  const b = a.bbox;
  if (lat < b[0] || lat > b[2] || lon < b[1] || lon > b[3]) return false;
  const [outline, ...holes] = a.rings;
  return !!outline && pointInRing(lat, lon, outline) && !holes.some((h) => pointInRing(lat, lon, h));
}

// ------------------------------------------------------------ mission check

/** A point on the mission path with its height. Null: unknown. */
interface PathPoint {
  seq: number;
  lat: number;
  lon: number;
  amsl: number | null;
  agl: number | null;
  /** The start of a leg of its own: not flown to from the point before. */
  start?: boolean;
  /** Flown to at a height over the ground (a terrain frame): it goes up and down with the ground on the way. */
  terrain?: boolean;
}

const FRAME_TERRAIN = 10;
const FRAME_GLOBAL_INT = 5;
const FRAME_TERRAIN_INT = 11;

/** How the vehicle flies the parts of a plan whose height no row gives. */
export interface PathFlight {
  /** Its way home on a Return row (terrainProfile.ts returnFlight). Null: at the height it has. */
  ret: ReturnFlight | null;
  /** It flies to a Land row with a place level and comes down over it (terrainProfile.ts landsLevel). */
  level: boolean;
}

/**
 * The flown path: home, then every item it flies to (not a camera target), with take-off,
 * land and RTL placed where the vehicle does them. `homeAmsl` turns
 * relative heights into AMSL; `ground` gives the terrain under a point
 * (AMSL), for floors measured from the ground. `flight`: how the vehicle comes
 * home and flies to a landing. The legs flown by a jump come last, each on its
 * own, under the jump's row.
 */
export function missionPath(items: MissionItem[], homeAmsl: number | null, ground: (lat: number, lon: number) => number | null = () => null, flight: PathFlight = { ret: null, level: false }): PathPoint[] {
  const out: PathPoint[] = [];
  const h = items[0];
  if (!h) return out;
  // Planned with no drone: no home yet, so the path starts at its first point and
  // heights over home stay unknown (counted as inside, checkMission).
  const home = h.x !== 0 || h.y !== 0 ? { lat: h.x, lon: h.y } : null;
  const g0 = home ? ground(home.lat, home.lon) : null;
  const homeA = home ? (homeAmsl ?? g0) : null;
  if (home) out.push({ seq: 0, lat: home.lat, lon: home.lon, amsl: homeA, agl: 0 });
  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    const last = out.at(-1);
    const cmd = it.command;
    if (cmd === CMD.NAV_RETURN_TO_LAUNCH) {
      if (!home || !out.length) continue;
      const last = { ...out.at(-1)!, terrain: false };
      // Comes back at its height, or at its return height, then lands at home or at the rally point it picks.
      // After a landing it stays where it is: no climb.
      const landed = items.slice(1, i).some(isLanding);
      const rally = landed ? null : (flight.ret?.to?.(last, home) ?? null);
      // While the vehicle doesn't have the rally points it flies home: there and back the same way, then home.
      const from = out.length;
      for (const to of rally && flight.ret?.unsent ? [rally, null] : [rally]) {
        const [dest, gd] = to ? [to, ground(to.lat, to.lon)] : [home, g0];
        const back = landed || !flight.ret ? null : returnHeight(flight.ret, to && rallyOverHome(to, gd, homeA));
        const over = last.amsl !== null && homeA !== null ? last.amsl - homeA : last.agl;
        const at = back === null || over === null ? over : flight.ret!.slope ? back : Math.max(over, back);
        const lift = at !== null && over !== null ? at - over : 0;
        if (rally && !to) out.push(...out.slice(from, -1).reverse(), { ...last, seq: i });
        // Climbs to it where it is, unless it flies there in a straight line.
        if (lift > 0 && !flight.ret!.slope) out.push({ ...last, seq: i, amsl: last.amsl === null ? null : last.amsl + lift, agl: last.agl === null ? null : last.agl + lift });
        const amsl = last.amsl === null ? null : last.amsl + lift;
        const { lat, lon } = dest;
        out.push({ ...last, seq: i, lat, lon, amsl, agl: to && amsl !== null && gd !== null ? amsl - gd : at });
        out.push({ seq: i, lat, lon, amsl: to ? gd : homeA, agl: 0 });
      }
      continue;
    }
    const hasPos = isRoutePoint(it) && (it.x !== 0 || it.y !== 0);
    if (!hasPos && !last) continue;
    const lat = hasPos ? it.x : last!.lat;
    const lon = hasPos ? it.y : last!.lon;
    if (!hasPos && cmd !== CMD.NAV_TAKEOFF && cmd !== 84 /* NAV_VTOL_TAKEOFF */ && !isLanding(it) && !keepsHeight(it)) continue;
    const g = ground(lat, lon);
    let amsl: number | null;
    let agl: number | null;
    if (isLanding(it)) {
      if (last && levelLanding(it, flight.level)) out.push({ seq: i, lat, lon, amsl: last.amsl, agl: last.amsl !== null && g !== null ? last.amsl - g : last.agl });
      amsl = g;
      agl = 0;
    } else if (keepsHeight(it)) {
      // The first point of a plan with no home: the height it comes at isn't known.
      amsl = last?.amsl ?? null;
      agl = amsl !== null && g !== null ? amsl - g : (last?.agl ?? null);
      // Down to the ground with the package, then up again to go on.
      out.push({ seq: i, lat, lon, amsl, agl }, { seq: i, lat, lon, amsl: g, agl: 0 });
    } else if (it.frame === FRAME_GLOBAL || it.frame === FRAME_GLOBAL_INT) {
      amsl = it.z;
      agl = g !== null ? it.z - g : homeA !== null ? it.z - homeA : null;
    } else if (it.frame === FRAME_TERRAIN || it.frame === FRAME_TERRAIN_INT) {
      agl = it.z;
      amsl = g !== null ? g + it.z : null;
    } else {
      // Relative to home. Above the ground: the climb plus how much lower the
      // ground is than at home (both from the same terrain source), else as
      // if the ground were as high as home. Unknown with no home.
      amsl = homeA !== null ? homeA + it.z : null;
      agl = g0 !== null && g !== null ? it.z + g0 - g : home ? it.z : null;
    }
    out.push({ seq: i, lat, lon, amsl, agl, ...(it.frame === FRAME_TERRAIN || it.frame === FRAME_TERRAIN_INT ? { terrain: true } : {}) });
  }
  const jumps = jumpLegs(items, out.map((p) => p.seq)).flatMap((j) => {
    const from = out.filter((p) => p.seq === j.from).at(-1)!;
    const to = { ...out.find((p) => p.seq === j.to)! };
    // Flown to at the height before it: the height this leg starts at.
    const level = keepsHeight(items[j.to]) || levelLanding(items[j.to], flight.level);
    if (level) {
      to.agl = to.agl === null || to.amsl === null || from.amsl === null ? null : to.agl + from.amsl - to.amsl;
      to.amsl = from.amsl;
    }
    const down = level && isLanding(items[j.to]) ? [{ ...out.filter((p) => p.seq === j.to).at(-1)!, seq: j.row }] : [];
    return [{ ...from, seq: j.row, start: true }, { ...to, seq: j.row }, ...down];
  });
  return [...out, ...jumps];
}

export interface Conflict {
  airspace: Airspace;
  /** First and last mission rows whose legs are inside. */
  from: number;
  to: number;
  /** False when a height it needed was unknown and the leg was counted as inside. */
  heightKnown: boolean;
}

export interface NearAirport {
  airport: Airport;
  /** Closest the path comes, metres. */
  distM: number;
  from: number;
}

/** Height to compare with a limit, or null when unknown. */
const heightFor = (l: Limit, p: { amsl: number | null; agl: number | null }) => (l.datum === "gnd" ? (p.agl === null ? null : Math.max(0, p.agl)) : p.amsl);

/** Rounding slack at floors and ceilings (unit conversions, interpolation), metres. */
const EPS_M = 0.5;

/** Spacing of the samples along each leg, metres. */
const STEP_M = 50;

/** Spacing in height, so a straight descent can't skip a zone between its ends, metres. */
const STEP_UP_M = 5;

/**
 * Points along the path every ~50 m (every ~5 m of climb or descent), heights eased linearly
 * between rows. `ground`: the ground under each of these points (samplePath without it gives
 * them), for the hills and valleys between two rows: over them a level leg's height over the
 * ground changes, and a terrain-following leg's height above sea level.
 */
export function samplePath(path: PathPoint[], ground?: (number | null)[]): PathPoint[] {
  const out: PathPoint[] = [];
  const lerp = (a: number | null, b: number | null, k: number) => (a === null || b === null ? null : a + (b - a) * k);
  const rise = (a: number | null, b: number | null) => (a === null || b === null ? 0 : Math.abs(b - a));
  for (let i = 0; i < path.length; i++) {
    const b = path[i];
    if (i === 0 || b.start) {
      out.push(b);
      continue;
    }
    const a = path[i - 1];
    const d = distanceM(a.lat, a.lon, b.lat, b.lon);
    const up = Math.max(rise(a.amsl, b.amsl), rise(a.agl, b.agl));
    const n = Math.min(400, Math.max(1, Math.ceil(d / STEP_M), Math.ceil(up / STEP_UP_M)));
    const from = out.length - 1;
    for (let k = 1; k <= n; k++) {
      const f = k / n;
      const p: PathPoint = { seq: b.seq, lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, amsl: lerp(a.amsl, b.amsl, f), agl: lerp(a.agl, b.agl, f) };
      // How much the ground here is over the line between the ground at the two rows.
      const here = ground?.[from + k] ?? null;
      const line = lerp(ground?.[from] ?? null, ground?.[from + n] ?? null, f);
      const hill = here === null || line === null ? 0 : here - line;
      if (b.terrain) p.amsl = p.amsl === null ? null : p.amsl + hill;
      else p.agl = p.agl === null ? null : p.agl - hill;
      out.push(p);
    }
  }
  return out;
}

/** Airspace the mission path enters, in the order it enters them. `ground`: as for samplePath. */
export function checkMission(path: PathPoint[], airspace: Airspace[], include: (a: Airspace) => boolean = () => true, ground?: (number | null)[]): Conflict[] {
  const samples = samplePath(path, ground);
  const found = new Map<string, Conflict>();
  for (const a of airspace) {
    if (!include(a)) continue;
    for (const p of samples) {
      if (!contains(a, p.lat, p.lon)) continue;
      const lo = heightFor(a.lower, p);
      const hi = heightFor(a.upper, p);
      // Unknown heights count as inside: a warning too many beats one too few.
      const inside = (lo === null || lo >= a.lower.m - EPS_M) && (hi === null || hi <= a.upper.m + EPS_M);
      if (!inside) continue;
      const known = lo !== null && hi !== null;
      const c = found.get(a.id);
      if (c) {
        c.from = Math.min(c.from, p.seq);
        c.to = Math.max(c.to, p.seq);
        c.heightKnown &&= known;
      } else found.set(a.id, { airspace: a, from: p.seq, to: p.seq, heightKnown: known });
    }
  }
  return [...found.values()].sort((x, y) => x.from - y.from || x.to - y.to);
}

/** Airports within `ringKm` of the path (heliports and seaplane bases left out). */
export function nearAirports(path: PathPoint[], airports: Airport[], ringKm: number): NearAirport[] {
  if (!ringKm || !path.length) return [];
  const samples = samplePath(path);
  const out: NearAirport[] = [];
  for (const ap of airports) {
    if (ap.kind === "heliport" || ap.kind === "seaplane") continue;
    let best = Infinity;
    let from = 0;
    for (const p of samples) {
      const d = distanceM(p.lat, p.lon, ap.lat, ap.lon);
      if (d < best) {
        best = d;
        from = p.seq;
      }
    }
    if (best <= ringKm * 1000) out.push({ airport: ap, distM: best, from });
  }
  return out.sort((a, b) => a.distM - b.distM);
}

/** `[s, w, n, e]` around the mission, padded by `padM`; null without positions. */
export function missionBbox(items: MissionItem[], padM = 0): [number, number, number, number] | null {
  let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity;
  for (const it of items) {
    if (it.x === 0 && it.y === 0) continue;
    if (it.seq !== 0 && !isNavWithPosition(it)) continue;
    s = Math.min(s, it.x);
    n = Math.max(n, it.x);
    w = Math.min(w, it.y);
    e = Math.max(e, it.y);
  }
  if (!Number.isFinite(s)) return null;
  const dLat = padM / 111_320;
  const dLon = padM / (111_320 * Math.max(0.05, Math.cos((((s + n) / 2) * Math.PI) / 180)));
  return [s - dLat, w - dLon, n + dLat, e + dLon];
}

/** Worst category among conflicts, for the chip's colour. */
export function worst(c: Conflict[]): Category | null {
  for (const k of CATEGORIES) if (c.some((x) => x.airspace.category === k)) return k;
  return null;
}

/** The Plan check's latest result, which the map layer highlights. */
export const useAirspaceCheck = create<{ conflicts: Conflict[]; near: NearAirport[] }>(() => ({ conflicts: [], near: [] }));
