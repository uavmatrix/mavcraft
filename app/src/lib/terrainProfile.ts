// Terrain profile under the planned route: ground elevation along every leg
// against the altitude the vehicle will fly, with clearance warnings.
//
// Altitudes are worked out in metres above sea level. Relative waypoints are
// measured from the ground at home (from the same elevation source, so a GPS
// vs. terrain-model offset can't make up a warning); terrain-frame waypoints
// follow the ground along the leg, as ArduPilot does with terrain data.
import { useEffect } from "react";
import { create } from "zustand";
import type { MissionItem } from "./core";
import { distanceM } from "./geo";
import { CMD, divesUnder, ignoresAltitude, isLanding, isNavWithPosition, isRoutePoint, jumpLegs, keepsHeight, returnLeg, PLACE_HEIGHT } from "./mission";
import { withVehicleHome } from "./homeItem";
import { groundElevation, quickGround } from "./offline";
import { vehicleSpeeds } from "./missionStats";
import { paramValue } from "./paramNames";
import { rallyOverHome, rallyUnsent, returnHeight, returnToKey, returnToRule, type ReturnTo } from "./returnTo";
import { useGeo } from "./geofence";
import { definePrefs } from "./prefs";
import { useApp } from "./store";
import { currentVehicle, planVehicle, useSurveyPrefs, type FlownBy } from "./surveyState";

export type ProfileFrame = "amsl" | "rel" | "agl";

export const useProfilePrefs = definePrefs("terrainProfile", {
  show: false,
  frame: "rel" as ProfileFrame,
  /** Warn where the route comes closer than this to the ground, metres. */
  minClearance: 20,
});

/** Where the pointer is on the profile, for the map to mark. */
export const useProfileCursor = create<{ at: { lat: number; lon: number } | null }>(() => ({ at: null }));

/** Whether the ground isn't known everywhere under the route (no internet and nothing stored): it can't be said to be clear then. */
export const groundMissing = (p: Profile): boolean => p.ground.includes(null) || !!p.jumps?.some(groundMissing);

/** How long until ground that couldn't be read is asked for again. */
const RETRY_MS = 15_000;
/** Goes up when it is asked for again. */
export const useGroundRetry = create<{ n: number }>(() => ({ n: 0 }));

/** Asks again in a while, or as soon as there is internet, when ground is missing under `p`. Returns how to call it off. */
export function askGroundAgain(p: Profile | null): (() => void) | undefined {
  if (!p || !groundMissing(p)) return;
  const n = useGroundRetry.getState().n;
  // Once for everybody who waits for it.
  const again = () => useGroundRetry.getState().n === n && useGroundRetry.setState({ n: n + 1 });
  const timer = window.setTimeout(again, RETRY_MS);
  window.addEventListener("online", again);
  return () => {
    window.clearTimeout(timer);
    window.removeEventListener("online", again);
  };
}

/** For a component that works out a profile: goes up when it should do so again, because ground was missing in the last one. */
export function useMissingGround(p: Profile | null): number {
  const n = useGroundRetry((r) => r.n);
  useEffect(() => askGroundAgain(p), [p, n]);
  return n;
}

/** Whether two profiles stand on the same ground, so the new one says nothing new. */
export const sameGround = (a: Profile, b: Profile): boolean => a.homeGround === b.homeGround && a.ground.length === b.ground.length && a.ground.every((g, i) => g === b.ground[i]) && (a.jumps?.length ?? 0) === (b.jumps?.length ?? 0) && (a.jumps ?? []).every((j, i) => sameGround(j, b.jumps![i]));

const TERRAIN_FRAMES = new Set([10, 11]);
const ABSOLUTE_FRAMES = new Set([0, 5]);

/**
 * Deeper than this the route is under the ground, whatever leg it is on. The
 * descent into a landing and the climb out end on the ground, and its heights
 * are no finer than this, so they count as inside it only from here on.
 */
export const UNDER_M = 3;

/**
 * The least height over the ground to keep on the leg into vertex `v`: the
 * minimum. The descent into a landing (not the level flight to one) comes down
 * to the ground, so there it is only not to be under it. Null: not checked, a
 * landing in a terrain frame, where the vehicle follows the ground down.
 */
export function legFloor(v: Pick<Vertex, "land" | "holds" | "frame"> | undefined, minClearance: number): number | null {
  if (!v?.land || v.holds) return minClearance;
  return TERRAIN_FRAMES.has(v.frame) ? null : -UNDER_M;
}

export interface Vertex {
  /** Mission row; 0 is home. */
  seq: number;
  lat: number;
  lon: number;
  /** As written in the mission, frame dependent. */
  z: number;
  frame: number;
  /** Distance along the route, metres. */
  d: number;
  /** The leg into this vertex ends in a landing. */
  land: boolean;
  /** Flown to level, at the sea-level height of the vertex before (keepsHeight, levelLanding): `z` and `frame` are that one's, and the row's own height changes nothing. */
  holds?: boolean;
}

/** Q_OPTIONS bit 2: a QuadPlane lands a Land row as a plane. */
const Q_ALLOW_FW_LAND = 4;

/**
 * Whether the vehicle flies to a Land row with a place at the height it has
 * and only comes down over it, as copters do (ArduCopter: "fly to that
 * location at current altitude"; PX4: "ignoring waypoint altitude"), where a
 * plane glides down to it. An ArduPilot QuadPlane does too: it takes a Land
 * row as a VTOL landing, unless Q_OPTIONS allows fixed-wing landings (bit 2).
 * With no vehicle connected: the one Plan is set to plan for.
 */
export function landsLevel(): boolean {
  const { v, connected } = currentVehicle();
  const s = useApp.getState();
  if (!v) return connected && s.t?.class === "copter";
  if (v.family === "multirotor") return true;
  if (v.family !== "plane" || !v.vtol || v.firmware !== "ardupilot") return false;
  const options = connected ? (paramValue(s.params, "Q_OPTIONS", v.firmware) ?? 0) : 0;
  return !(options & Q_ALLOW_FW_LAND);
}
/**
 * A landing flown to level: a VTOL landing (ArduPlane and PX4 aim for the
 * height they have), and the Land row of a copter or an ArduPilot QuadPlane
 * (`copter`: landsLevel). Not one in a terrain frame, where ArduCopter keeps the height over the
 * ground it has.
 */
export function levelLanding(it: MissionItem, copter: boolean): boolean {
  if (it.command === 85 /* NAV_VTOL_LAND */) return true;
  return copter && it.command === CMD.NAV_LAND && !TERRAIN_FRAMES.has(it.frame);
}

export interface Sample {
  d: number;
  lat: number;
  lon: number;
  /** Index of the vertex the leg leads to. */
  to: number;
}

/** The route's corners: home, then every item it flies to (not a camera target; a takeoff or VTOL takeoff without one climbs at the previous spot).
 *  `copter`: a Land row is flown to at the height before it (landsLevel); what matters only for the heights. */
export function routeVertices(items: MissionItem[], copter = false): Vertex[] {
  const out: Vertex[] = [];
  const home = items[0];
  if (home && (home.x !== 0 || home.y !== 0)) out.push({ seq: 0, lat: home.x, lon: home.y, z: 0, frame: 3, d: 0, land: false });
  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    const prev = out[out.length - 1];
    let lat: number;
    let lon: number;
    if (isRoutePoint(it)) [lat, lon] = [it.x, it.y];
    else if ((it.command === CMD.NAV_TAKEOFF || it.command === 84) /* NAV_VTOL_TAKEOFF */ && prev) [lat, lon] = [prev.lat, prev.lon];
    else continue;
    const d = prev ? prev.d + distanceM(prev.lat, prev.lon, lat, lon) : 0;
    if (prev && (keepsHeight(it) || levelLanding(it, copter))) out.push({ seq: i, lat, lon, z: prev.z, frame: prev.frame, d, land: isLanding(it), holds: true });
    else out.push({ seq: i, lat, lon, z: it.z, frame: it.frame, d, land: isLanding(it) });
  }
  return out;
}

/** Items with a position that the vehicle doesn't fly to: a camera target (ROI), a home to set. */
export function lookVertices(items: MissionItem[]): Vertex[] {
  return items.flatMap((it, i) => (i > 0 && isNavWithPosition(it) && !isRoutePoint(it) ? [{ seq: i, lat: it.x, lon: it.y, z: it.z, frame: it.frame, d: 0, land: false }] : []));
}

/** Points along the route about `step` metres apart, every vertex included. */
export function sampleRoute(v: Vertex[], step: number): Sample[] {
  const out: Sample[] = [];
  if (!v.length) return out;
  out.push({ d: v[0].d, lat: v[0].lat, lon: v[0].lon, to: 0 });
  for (let k = 1; k < v.length; k++) {
    const a = v[k - 1];
    const b = v[k];
    const len = b.d - a.d;
    const n = Math.max(1, Math.ceil(len / step));
    for (let j = 1; j <= n; j++) {
      const f = j / n;
      out.push({ d: a.d + len * f, lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, to: k });
    }
  }
  return out;
}

/** A sensible spacing: about 300 samples over the route, no finer than 10 m. withHighGround looks between them. */
export function stepFor(total: number) {
  return Math.max(10, total / 300);
}

type Elevation = (lat: number, lon: number) => Promise<number | null>;

/** How far apart the ground is looked at between two samples, m: about as far as its data has heights. */
const LOOK_M = 30;
/** And how often over a route at most: a very long one is looked at less closely. */
const MAX_LOOKS = 10_000;
/** Ground that stands out less than this between two samples is left out, m. */
const BUMP_M = 2;

/**
 * The samples with the high ground between them added. On a long route they are
 * hundreds of metres apart (a survey of 95 km: 318 m), and a ridge between two
 * of them went unseen. Each stretch gets its highest spot, and the one that
 * stands out most from a slope. `look` is asked often, so it must be quick.
 */
export async function withHighGround(samples: Sample[], look: Elevation): Promise<Sample[]> {
  const total = samples.length ? samples[samples.length - 1].d - samples[0].d : 0;
  const step = Math.max(LOOK_M, total / MAX_LOOKS);
  if (!samples.some((s, i) => i > 0 && s.d - samples[i - 1].d > step)) return samples;
  const at = (s: { lat: number; lon: number }) => look(s.lat, s.lon).catch(() => null);
  const between = samples.map((b, i) => {
    const a = samples[i - 1];
    const n = a ? Math.ceil((b.d - a.d) / step) : 0;
    return Array.from({ length: Math.max(0, n - 1) }, (_, k): Sample => {
      const f = (k + 1) / n;
      return { d: a.d + (b.d - a.d) * f, lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, to: b.to };
    });
  });
  // Along the route in one go, so that it asks for each map tile of heights once.
  const looked = await Promise.all(samples.map((b, i) => Promise.all([...between[i], b].map(at))));
  const ends = looked.map((x) => x.at(-1)!);
  return samples.flatMap((b, i) => {
    const from = ends[i - 1] ?? null;
    const to = ends[i];
    if (from === null || to === null) return [b];
    /** The spot of this stretch that is highest over `base` (part of the way → height), -1 for none. */
    const highest = (base: (f: number) => number) => {
      let best = -1;
      let most = BUMP_M;
      looked[i].slice(0, -1).forEach((h, k) => {
        const over = h === null ? 0 : h - base((k + 1) / looked[i].length);
        if (over > most) [best, most] = [k, over];
      });
      return best;
    };
    const picked = new Set([highest(() => Math.max(from, to)), highest((f) => from + (to - from) * f)]);
    return [...between[i].filter((_, k) => picked.has(k)), b];
  });
}

/** The samples of a route with its high ground, and the ground under each. */
async function groundAlong(v: Vertex[], elev: Elevation): Promise<{ samples: Sample[]; ground: (number | null)[] }> {
  const under = (s: Sample) => elev(s.lat, s.lon).catch(() => null);
  const even = sampleRoute(v, stepFor(v[v.length - 1].d - v[0].d));
  // Asked for at once: they can take a while, and the check before a write waits a few seconds only.
  const known = new Map(even.map((s) => [s, under(s)]));
  // A height from Kartverket is a request of its own: there the high spots are found with the terrain tiles.
  const samples = await withHighGround(even, elev === groundElevation ? quickGround : elev);
  return { samples, ground: await Promise.all(samples.map((s) => known.get(s) ?? under(s))) };
}

export interface Profile {
  samples: Sample[];
  /** Ground AMSL at each sample; null where unknown. */
  ground: (number | null)[];
  /** Planned altitude AMSL at each sample; null where it can't be known. */
  planned: (number | null)[];
  vertices: (Vertex & { amsl: number | null })[];
  /** Places off the route (lookVertices), with the ground under each, for their pins in 3D. */
  looks?: (Vertex & { amsl: number | null; ground: number | null })[];
  homeGround: number | null;
  /** No home is known (planned with no drone): heights over home are measured from the ground at the route's first point. */
  homeGuessed: boolean;
  total: number;
  /** Stretches closer to the ground than the minimum, by the mission row they lead to. */
  warnings: { seq: number; clearance: number; d: number }[];
  /** The legs flown by jumps, and the flight home after a Return row, each a profile of its own: they are not on the route, so not on its chart. Their `d` go on after its end. */
  jumps?: Profile[];
  /** Driven by a rover or boat: the route lies on the ground whatever heights its rows have, so nothing is too low. Or dived by a submarine, at its rows' depths. */
  surface?: true;
  /** This profile is the flight home after a Return row, which ends over home (or a rally point) at the row's number. `lift`: metres the vehicle climbs to its return height before it sets off. */
  ret?: { lift: number; /** The way home flown only while the plan's rally points are not on the vehicle: checked, not drawn. */ unsent?: true };
}

/**
 * How the vehicle flies home on a Return row. `alt`: the least height over
 * home it comes back at (null: the height it has). `slope`: it flies straight
 * from the height it has to that height over home, as on a leg between two
 * waypoints (ArduPlane glides down to its RTL altitude on the way home, or
 * climbs to it); else it climbs to it where it is and comes back level
 * (ArduCopter's RTL_ALT, PX4's RTL_RETURN_ALT).
 */
export interface ReturnFlight {
  alt: number | null;
  slope: boolean;
  /** `alt` counts from the place it returns to, not from home (PX4 over a rally point). */
  over?: boolean;
  /** The rally point it returns to instead of home, if any. */
  to?: ReturnTo;
  /** The rally points are not written to the vehicle: until they are it flies home, which is checked too. */
  unsent?: boolean;
}

/** The way home of the connected vehicle from its own parameters, else of the one picked to plan for (planVehicle). Null: its heights are not checked (a rover, boat or submarine). */
export function returnFlight(s: FlownBy = useApp.getState(), rally = useGeo.getState().rally): ReturnFlight | null {
  const v = planVehicle(s);
  const { firmware, class: cls, vtol, params } = v;
  if (ignoresAltitude(firmware, cls) || divesUnder(firmware, cls)) return null;
  const ardu = firmware === "ardupilot";
  const m = vehicleSpeeds(params, firmware, cls, vtol).model;
  return { alt: m.rtlAlt, slope: m.rtlSlope, ...(rally.length ? { over: !ardu, to: returnToRule(rally, v), unsent: rallyUnsent() } : {}) };
}

/** The same as text, with how it flies to a landing, to check the ground again when the vehicle, its return height or the vehicle planned for changes. */
export const returnFlightKey = (s?: FlownBy): string => {
  const r = returnFlight(s);
  return `${r ? `${r.alt},${r.slope}` : ""}|${landsLevel()}|${returnToKey()}`;
};

/** returnFlightKey for a component: it also follows the vehicle picked to plan for while none is connected. */
export function useFlightKey(): string {
  useSurveyPrefs((p) => p.planFor);
  useGeo((g) => g.rally);
  useGeo((g) => g.rallyDirty);
  return useApp(returnFlightKey);
}

/** Whether the route is driven, not flown: by the connected vehicle, else by the one picked to plan for. */
export function drivesRoute(): boolean {
  const v = planVehicle();
  return ignoresAltitude(v.firmware, v.class);
}

/** Whether the route is the connected submarine's (none can be picked to plan for): under the water, where the ground's height isn't known. */
export function divesRoute(): boolean {
  const v = planVehicle();
  return divesUnder(v.firmware, v.class);
}

/** Combine the route with ground heights. `ground[i]` belongs to `samples[i]`; `vertexGround[k]` to vertex k. */
export function buildProfile(
  vertices: Vertex[],
  samples: Sample[],
  ground: (number | null)[],
  vertexGround: (number | null)[],
  minClearance: number,
  looks: { v: Vertex; ground: number | null }[] = [],
  /** The ground at home, when the first vertex isn't home. */
  home?: number | null,
): Profile {
  const homeGuessed = vertices.length > 0 && vertices[0].seq !== 0;
  const homeGround = home !== undefined ? home : (vertexGround[0] ?? null);
  const amslAt = (v: Vertex, g: number | null): number | null => {
    if (v.seq === 0) return g;
    if (ABSOLUTE_FRAMES.has(v.frame)) return v.z;
    if (TERRAIN_FRAMES.has(v.frame)) return g === null ? null : g + v.z;
    return homeGround === null ? null : homeGround + v.z;
  };
  const vx: Profile["vertices"] = [];
  for (const [k, v] of vertices.entries()) vx.push({ ...v, amsl: v.holds && k > 0 ? vx[k - 1].amsl : amslAt(v, vertexGround[k]) });
  // Height above the ground a terrain-following leg starts from.
  const aglAt = (k: number): number | null => {
    const v = vx[k];
    if (v.seq === 0) return 0;
    if (!v.holds) return v.z;
    const g = vertexGround[k];
    return v.amsl === null || g === null ? null : v.amsl - g;
  };
  const planned = samples.map((s, i) => {
    if (s.to === 0) return vx[0]?.amsl ?? null;
    const a = vx[s.to - 1];
    const b = vx[s.to];
    const len = b.d - a.d;
    const f = len > 0 ? (s.d - a.d) / len : 1;
    // Terrain-following leg: keep the height above ground, blended between the ends.
    if (!b.holds && TERRAIN_FRAMES.has(b.frame) && (TERRAIN_FRAMES.has(a.frame) || a.seq === 0)) {
      const g = ground[i];
      const za = aglAt(s.to - 1);
      return g === null || za === null ? null : g + za + (b.z - za) * f;
    }
    if (a.amsl === null || b.amsl === null) return null;
    return a.amsl + (b.amsl - a.amsl) * f;
  });
  // Warnings: skip the climb out of home. The descent into a landing counts only where it runs into the ground (legFloor).
  const warnings: Profile["warnings"] = [];
  const firstAir = vertices[0]?.seq === 0 ? 2 : 1;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const p = planned[i];
    const g = ground[i];
    const floor = legFloor(vx[s.to], minClearance);
    if (s.to < firstAir || floor === null || p === null || g === null) continue;
    const c = p - g;
    if (c >= floor) continue;
    const seq = vx[s.to].seq;
    const w = warnings[warnings.length - 1];
    if (w && w.seq === seq) {
      if (c < w.clearance) Object.assign(w, { clearance: c, d: s.d });
    } else warnings.push({ seq, clearance: c, d: s.d });
  }
  return { samples, ground, planned, vertices: vx, looks: looks.map((l) => ({ ...l.v, amsl: amslAt(l.v, l.ground), ground: l.ground })), homeGround, homeGuessed, total: vertices[vertices.length - 1]?.d ?? 0, warnings };
}

/**
 * The profile as it would be with one row `dz` metres higher, for drawing
 * while the row is dragged. Rows flown to at the height before them
 * (keepsHeight) move along; the ground stays.
 */
export function raiseRow(p: Profile, seq: number, dz: number): Profile {
  const at = p.vertices.findIndex((v) => v.seq === seq);
  if (at < 0 || dz === 0) return p;
  let last = at;
  while (p.vertices[last + 1]?.holds) last++;
  const up = p.vertices.map((_, k) => (k >= at && k <= last ? dz : 0));
  return {
    ...p,
    vertices: p.vertices.map((v, k) => (up[k] && v.amsl !== null ? { ...v, amsl: v.amsl + dz, z: v.z + dz } : v)),
    planned: p.planned.map((a, i) => {
      const s = p.samples[i];
      if (a === null) return a;
      if (s.to === 0) return a + up[0];
      const [from, to] = [p.vertices[s.to - 1], p.vertices[s.to]];
      const f = to.d > from.d ? (s.d - from.d) / (to.d - from.d) : 1;
      return a + up[s.to - 1] * (1 - f) + up[s.to] * f;
    }),
  };
}

/** Values for the chart in the chosen frame. */
export function inFrame(p: Profile, frame: ProfileFrame) {
  const shift = (v: number | null, i: number): number | null => {
    if (v === null) return null;
    if (frame === "amsl") return v;
    if (frame === "rel") return p.homeGround === null ? null : v - p.homeGround;
    const g = p.ground[i];
    return g === null ? null : v - g;
  };
  return {
    ground: p.ground.map((g, i) => (frame === "agl" ? (g === null ? null : 0) : shift(g, i))),
    planned: p.planned.map(shift),
  };
}

/**
 * A profile with no route, only the places beside it (lookVertices) and home:
 * a plan with nothing but a camera target still shows its pin in 3D. So does
 * the first waypoint of a plan with no home yet. Null when there are none.
 */
export async function looksProfile(items: MissionItem[], elev: (lat: number, lon: number) => Promise<number | null>): Promise<Profile | null> {
  const at = lookVertices(items);
  const v = routeVertices(withVehicleHome(items)).slice(0, 1);
  const lone = v.length > 0 && v[0].seq !== 0;
  if (!at.length && !lone) return null;
  const get = (x: Vertex) => elev(x.lat, x.lon).catch(() => null);
  const [home, looks] = await Promise.all([Promise.all(v.map(get)), Promise.all(at.map(async (x) => ({ v: x, ground: await get(x) })))]);
  return buildProfile(v, lone ? sampleRoute(v, 1) : [], lone ? home : [], home, 0, looks);
}

/** The profile with nothing in it too low. */
const unchecked = (p: Profile): Profile => ({ ...p, surface: true, warnings: [], ...(p.jumps ? { jumps: p.jumps.map((j) => ({ ...j, surface: true as const, warnings: [] })) } : {}) });

/** Fetch ground heights and build the profile. `elev` is offline.groundElevation (injected for tests).
 *  A home row without a spot (planned with no drone) is the vehicle's home once it has one.
 *  `ret`: how the vehicle flies home on a Return row (null: not checked). `copter`: it flies to a Land row level (landsLevel).
 *  `surface`: it drives the route; "under": it dives below the surface the ground heights give. */
export async function computeProfile(
  items: MissionItem[],
  minClearance: number,
  elev: (lat: number, lon: number) => Promise<number | null>,
  ret: ReturnFlight | null = returnFlight(),
  copter = landsLevel(),
  surface: boolean | "under" = divesRoute() ? "under" : drivesRoute(),
): Promise<Profile | null> {
  if (surface === "under") {
    const p = await computeProfile(items, 0, elev, null, copter, false);
    return p && unchecked(p);
  }
  if (surface) {
    // On the ground all the way: at no height over it, and with no clearance to keep. A camera target keeps its own height.
    const p = await computeProfile(items.map((it, i) => (i > 0 && !PLACE_HEIGHT.has(it.command) ? { ...it, z: 0, frame: 10 } : it)), 0, elev, null, false, false);
    return p && unchecked(p);
  }
  const v = routeVertices(withVehicleHome(items), copter);
  if (v.length < 2) return null;
  const { samples, ground } = await groundAlong(v, elev);
  const vertexGround = await Promise.all(v.map((x) => elev(x.lat, x.lon).catch(() => null)));
  const looks = await Promise.all(lookVertices(items).map(async (x) => ({ v: x, ground: await elev(x.lat, x.lon).catch(() => null) })));
  const p = buildProfile(v, samples, ground, vertexGround, minClearance, looks);
  const jumps: Profile[] = [];
  let end = p.total;
  for (const j of jumpLegs(items, v.map((x) => x.seq))) {
    const [a, b] = [j.from, j.to].map((seq) => v.findIndex((x) => x.seq === seq));
    // Off the ground after a landing: a climb out, as from home.
    if (v[a].land || v[a].seq === 0) continue;
    // From a row flown to at the height before it: at that height. To one: at the height of this leg's start.
    const from = { ...v[a], ...(v[a].holds && p.vertices[a].amsl !== null ? { z: p.vertices[a].amsl!, frame: 0 } : {}), d: end + 1 };
    const to = { ...v[b], d: from.d + distanceM(v[a].lat, v[a].lon, v[b].lat, v[b].lon) };
    const { samples: s, ground: g } = await groundAlong([from, to], elev);
    jumps.push(buildProfile([from, to], s, g, [vertexGround[a], vertexGround[b]], minClearance, [], p.homeGround));
    end = to.d;
  }
  // The flight home after a Return row: the vehicle flies it too, over ground the route may never cross.
  const r = ret && v[0].seq === 0 ? returnLeg(items, v.map((x) => x.seq)) : null;
  const a = r ? v.findIndex((x) => x.seq === r.from) : -1;
  const start = a < 0 ? null : p.vertices[a].amsl;
  const rally = a < 0 ? null : (ret?.to?.(v[a], v[0]) ?? null);
  for (const to of rally && ret?.unsent ? [rally, null] : [rally]) {
    if (!r || !ret || start === null || p.homeGround === null) break;
    const dest = to ?? v[0];
    const len = distanceM(v[a].lat, v[a].lon, dest.lat, dest.lon);
    if (len < 1) continue;
    const under = to ? await elev(to.lat, to.lon).catch(() => null) : vertexGround[0];
    const back = returnHeight(ret, to && rallyOverHome(to, under, p.homeGround));
    const floor = back === null ? null : p.homeGround + back;
    const slope = ret.slope && floor !== null;
    // Level: at the height it has, or at its return height when that is higher.
    const at = slope ? start : Math.max(start, floor ?? start);
    const from: Vertex = { ...v[a], z: at, frame: 0, d: end + 1 };
    const over = { seq: r.row, lat: dest.lat, lon: dest.lon, frame: 0, d: from.d + len, land: false };
    const last: Vertex = slope ? { ...over, z: floor! } : { ...over, z: at, holds: true };
    const { samples: s, ground: g } = await groundAlong([from, last], elev);
    jumps.push({ ...buildProfile([from, last], s, g, [vertexGround[a], under], minClearance, [], p.homeGround), ret: { lift: at - start, ...(rally && !to ? { unsent: true } : {}) } });
    end = last.d;
  }
  return jumps.length ? { ...p, jumps } : p;
}

/**
 * The first leg that runs into the ground (planned altitude below the
 * terrain), from home on: its mission row, how far below, and where. Null
 * when none does, or when heights aren't known. The climb out of home doesn't
 * count, and the descent into a landing only where it is under the ground (see buildProfile). `ret`, `copter`, `surface`: as for computeProfile.
 */
export async function firstGroundHit(
  items: MissionItem[],
  elev: (lat: number, lon: number) => Promise<number | null>,
  ret: ReturnFlight | null = returnFlight(),
  copter = landsLevel(),
  surface: boolean | "under" = divesRoute() ? "under" : drivesRoute(),
): Promise<{ seq: number; clearance: number } | null> {
  const p = await computeProfile(items, 0, elev, ret, copter, surface).catch(() => null);
  const w = p && [p, ...(p.jumps ?? [])].flatMap((x) => x.warnings)[0];
  return w ? { seq: w.seq, clearance: w.clearance } : null;
}
