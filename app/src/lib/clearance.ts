// Clearance of the planned route over terrain and buildings, and the
// one-click fix for a leg that comes too close: how much to raise one end of
// the leg so every point of it clears the minimum again.
//
// Works on a terrain profile (lib/terrainProfile.ts). Building heights come
// from the 3D view when buildings are on: the top of whatever stands under
// each sample of the route, in metres above sea level, or null where nothing
// is known.
import { create } from "zustand";
import { hash } from "./maps";
import { legFloor, type Profile, type Sample } from "./terrainProfile";
import type { MissionItem } from "./core";

export type Obstacle = "terrain" | "building";

export interface LegClearance {
  /** Mission row the leg leads to. */
  seq: number;
  /** Mission row the leg starts at (0 is home). */
  fromSeq: number;
  /** Least clearance on the leg, metres (negative: the route goes through it). */
  clearance: number;
  /** Where along the route, metres, and on the map. */
  d: number;
  lat: number;
  lon: number;
  by: Obstacle;
  /** Flown by a jump or on the way home after a Return row: not a leg between two rows that follow each other. */
  jump?: boolean;
  /** The flight home after a Return row: it ends over home or a rally point, and `seq` is the Return row. */
  ret?: boolean;
  /** Where that flight ends: home, or the rally point it goes to. */
  end?: { lat: number; lon: number };
  /** Raise this row to this altitude (in the row's own frame) to clear the minimum; null if no end can be raised. */
  fix: { seq: number; z: number } | null;
}

/** The higher of ground and building under each sample. */
export function obstacles(p: Profile, buildings: (number | null)[] | null): { h: (number | null)[]; by: Obstacle[] } {
  const h: (number | null)[] = [];
  const by: Obstacle[] = [];
  p.ground.forEach((g, i) => {
    const b = p.surface ? null : (buildings?.[i] ?? null);
    if (b !== null && (g === null || b > g + 0.5)) {
      h.push(b);
      by.push("building");
    } else {
      h.push(g);
      by.push("terrain");
    }
  });
  return { h, by };
}

/** Samples closer than the minimum, by the same rules as the terrain profile:
 *  not the climb out of home, and the descent into a landing only where it runs into the ground. None on a rover or boat. */
export function lowSamples(p: Profile, buildings: (number | null)[] | null, minClearance: number): boolean[] {
  if (p.surface) return p.samples.map(() => false);
  const { h } = obstacles(p, buildings);
  const firstAir = p.vertices[0]?.seq === 0 ? 2 : 1;
  return p.samples.map((s, i) => {
    const pl = p.planned[i];
    const o = h[i];
    const floor = legFloor(p.vertices[s.to], minClearance);
    if (s.to < firstAir || floor === null || pl === null || o === null) return false;
    return pl - o < floor;
  });
}

/** The least height over the ground (or buildings) on the way, by the same rules; null when none is known. */
export function lowestClearance(p: Profile, buildings: (number | null)[] | null): number | null {
  const { h } = obstacles(p, buildings);
  let least: number | null = null;
  lowSamples(p, buildings, Infinity).forEach((counts, i) => {
    if (counts) least = Math.min(least ?? Infinity, p.planned[i]! - h[i]!);
  });
  for (const j of p.jumps ?? []) {
    const c = lowestClearance(j, null);
    if (c !== null) least = Math.min(least ?? Infinity, c);
  }
  return least;
}

/** Every leg that comes closer than the minimum, worst point first within the leg,
 *  with the smallest single raise that fixes it. `zOf(seq)` is the row's altitude now. */
export function legClearance(p: Profile, buildings: (number | null)[] | null, minClearance: number, zOf: (seq: number) => number): LegClearance[] {
  const { h, by } = obstacles(p, buildings);
  const low = lowSamples(p, buildings, minClearance);
  const out: LegClearance[] = [];
  const byLeg = new Map<number, number[]>();
  low.forEach((l, i) => {
    if (!l) return;
    const to = p.samples[i].to;
    const arr = byLeg.get(to) ?? [];
    arr.push(i);
    byLeg.set(to, arr);
  });
  // Every leg's samples, not only the low ones.
  const ofLeg = new Map<number, number[]>();
  if (byLeg.size)
    p.samples.forEach((s, i) => {
      const arr = ofLeg.get(s.to);
      if (arr) arr.push(i);
      else ofLeg.set(s.to, [i]);
    });
  for (const [to, idx] of [...byLeg].sort((a, b) => a[0] - b[0])) {
    let worst = idx[0];
    for (const i of idx) if (p.planned[i]! - h[i]! < p.planned[worst]! - h[worst]!) worst = i;
    // A raise of the end by D lifts a point at fraction f by f·D (heights are
    // blended linearly along a leg, in every frame); the start lifts it by (1−f)·D.
    let needEnd = 0;
    let needStart = 0;
    // The flight home ends at the vehicle's return height, not at one a row gives. And a landing stays where it is.
    let endOk = !p.ret && !p.vertices[to].land;
    // The descent into a landing counts from UNDER_M under the ground (legFloor), and the fix brings it up to the ground.
    const floor = legFloor(p.vertices[to], minClearance) ?? minClearance;
    const aim = Math.max(floor, 0);
    // Home stays where it is, and so does a landing: a plane flares at the altitude of its land item.
    let startOk = p.vertices[to - 1].seq !== 0 && !p.vertices[to - 1].land;
    // This leg's samples, plus its starting waypoint: that one is sampled as
    // the last point of the leg before, but a fix must clear it too.
    const legIdx = [...ofLeg.get(to)!];
    const before = legIdx[0] - 1;
    if (before >= 0 && p.samples[before].to === to - 1) legIdx.unshift(before);
    const a = p.vertices[to - 1];
    const len = p.vertices[to].d - a.d;
    for (const i of legIdx) {
      if (p.planned[i] === null || h[i] === null) continue;
      const c = p.planned[i]! - h[i]!;
      if (!(c < floor)) continue;
      const need = aim - c;
      const f = len > 0 ? Math.min(1, Math.max(0, (p.samples[i].d - a.d) / len)) : 1;
      if (f < 0.02) endOk = false;
      else needEnd = Math.max(needEnd, need / f);
      if (f > 0.98) startOk = false;
      else needStart = Math.max(needStart, need / (1 - f));
    }
    // A row flown to at the height before it can't be raised itself. As the end
    // it goes up with the start, so the whole leg does.
    if (a.holds) startOk = false;
    if (p.vertices[to].holds) {
      endOk = false;
      startOk = a.seq !== 0 && !a.holds && !a.land;
      needStart = legIdx.reduce((m, i) => (p.planned[i] === null || h[i] === null ? m : Math.max(m, aim - (p.planned[i]! - h[i]!))), 0);
    }
    const endSeq = p.vertices[to].seq;
    const startSeq = p.vertices[to - 1].seq;
    let fix: LegClearance["fix"] = null;
    const pick = (seq: number, need: number) => ({ seq, z: Math.ceil(zOf(seq) + need) });
    if (endOk && (!startOk || needEnd <= needStart)) fix = pick(endSeq, needEnd);
    // On the flight home the row it starts from must first come up to the height the vehicle climbs to anyway.
    else if (startOk) fix = pick(startSeq, needStart + (p.ret?.lift ?? 0));
    const s = p.samples[worst];
    out.push({ seq: endSeq, fromSeq: startSeq, clearance: p.planned[worst]! - h[worst]!, d: s.d, lat: s.lat, lon: s.lon, by: by[worst], fix });
  }
  // The legs jumps fly and the flight home, against the ground (buildings are measured along the route only).
  for (const j of p.jumps ?? []) out.push(...legClearance(j, null, minClearance, zOf).map((l) => ({ ...l, jump: true, ...(j.ret ? { ret: true, end: { lat: j.vertices[1].lat, lon: j.vertices[1].lon } } : {}) })));
  return out;
}

/** Building tops under the route, from the 3D view, for the profile strip.
 *  `key` ties them to the samples they were measured at. */
export interface BuildingTops {
  /** samplesKey of the route they were measured along. */
  key: string;
  /** What they were measured on: the building source and which load of it ("osm#2"). */
  surface: string;
  tops: (number | null)[] | null;
}

export const useBuildingTops = create<BuildingTops>(() => ({ key: "", surface: "", tops: null }));

/** Identifies a set of samples (same route, same spacing). */
export function samplesKey(samples: Sample[]): string {
  if (!samples.length) return "";
  return `${samples.length}|${hash(samples.map((s) => `${s.lat.toFixed(6)},${s.lon.toFixed(6)}`).join(";"))}`;
}

/** Building tops for this profile, if the 3D view measured them for it on
 *  the building source now picked (`buildings`, e.g. "osm"). */
export function topsFor(p: Profile | null, st: BuildingTops, buildings: string): (number | null)[] | null {
  if (!p || !st.tops || buildings === "none" || st.surface.split("#")[0] !== buildings) return null;
  return st.key === samplesKey(p.samples) ? st.tops : null;
}

/** The legs that are too low, for the Plan table's badges, the toolbar chip
 *  and the 2D Plan map's red legs, with the mission, the vehicle's home (vehicleHomeKey) and its way home (returnFlightKey) they were checked for.
 *  With the profile and building tops they came from, for the height profile and the map.
 *  Set by the Plan toolbar's TerrainCheck. */
export const useLowLegs = create<{ legs: LegClearance[]; mission: MissionItem[] | null; home: string; ret: string; profile: Profile | null; tops: (number | null)[] | null }>(() => ({
  legs: [],
  mission: null,
  home: "",
  ret: "",
  profile: null,
  tops: null,
}));

const bySeq = new WeakMap<LegClearance[], Map<number, LegClearance>>();
/** The low leg into row `seq`, if any: looked up by every row of the Plan table. */
export function lowLegAt(legs: LegClearance[], seq: number): LegClearance | undefined {
  let map = bySeq.get(legs);
  // A jump can lead to the same row as the route: the route's own leg counts first.
  if (!map) bySeq.set(legs, (map = new Map([...legs].reverse().map((l) => [l.seq, l]))));
  return map.get(seq);
}
