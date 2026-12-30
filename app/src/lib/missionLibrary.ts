// The mission library: missions saved by name and site as ordinary QGC .plan
// files under Documents/<app>/Missions (a folder per site). The core lists,
// saves, moves and deletes them (mavcraft_core::mission_library); this keeps
// the list for the Plan view's Library card and works out which site a
// mission belongs to from the logbook's sites.
import { create } from "zustand";
import { invoke } from "./vehicleInvoke";
import { inTauri, type MissionItem, type Opened, type PlanFence, type RallyPoint } from "./core";
import { distanceM } from "./geo";
import type { LatLon, Site } from "./logbook";
import { planSignature } from "./planOnVehicle";
import { useGeo } from "./geofence";
import { useApp } from "./store";

export interface LibraryMission {
  path: string;
  name: string;
  /** Site folder; "" for missions at the top of the library. */
  site: string;
  modifiedMs: number;
  /** Mission items, home left out. */
  items: number;
  home: LatLon | null;
  /** Home, or else the first item with a position. */
  at: LatLon | null;
  lengthM: number;
  fence: boolean;
  rally: number;
  /** Why the file could not be read. */
  error: string | null;
}

export interface Library {
  root: string;
  missions: LibraryMission[];
  sites: string[];
}

export const libraryApi = {
  list: () => invoke<Library>("missions_list"),
  save: (a: { site: string; name: string; items: MissionItem[]; fence?: PlanFence; rally?: RallyPoint[]; vehicle?: { autopilot: number; mav_type: number }; overwrite: boolean }) =>
    invoke<string>("missions_save", a),
  open: (path: string) => invoke<Opened>("missions_open", { path }),
  move: (path: string, site: string, name: string) => invoke<string>("missions_move", { path, site, name }),
  remove: (path: string) => invoke<void>("missions_delete", { path }),
};

interface LibraryStore {
  open: boolean;
  lib: Library | null;
  error: string | null;
  /** The library mission now in the planner (opened or saved), to save over it again. */
  current: { path: string; name: string; site: string } | null;
  set: (p: Partial<Omit<LibraryStore, "set">>) => void;
}

export const useLibrary = create<LibraryStore>((set) => ({ open: false, lib: null, error: null, current: null, set: (p) => set(p) }));

/**
 * The planner now holds another plan than the library mission opened or saved
 * last (read from the vehicle, a file, a drafted mission): Library › Save must
 * name it afresh, not save over that mission without asking. `was` and `now`
 * are given when it may still be the same plan (a mission read back).
 */
export function leaveLibraryMission(was?: MissionItem[], now?: MissionItem[]) {
  if (!useLibrary.getState().current) return;
  if (was && now && planSignature(was) === planSignature(now)) return;
  useLibrary.getState().set({ current: null });
}

/** The plan in the planner now, layer by layer. */
const planParts = () => {
  const { zones, ret, rally } = useGeo.getState();
  return [useApp.getState().mission, zones, ret, rally];
};
let opened: unknown[] | null = null;

/** The planner shows a plan just opened from a file. It counts as not on the vehicle yet (missionDirty), but nothing in it was changed.
 * Not when a fence or rally points that weren't saved (`was`) stay beside it, because the file brings none (`geo`): those would go without a word. */
export function markOpened(geo: { fence: boolean; rally: boolean }, was: { fenceDirty: boolean; rallyDirty: boolean }) {
  opened = (geo.fence || !was.fenceDirty) && (geo.rally || !was.rallyDirty) ? planParts() : null;
}

/** The plan was saved: the file may hold another one than was opened, so an undo back to that one is a change. */
export const forgetOpened = () => void (opened = null);

/** Whether the planner still shows that plan, untouched: another one can take its place without asking. */
export const isAsOpened = (): boolean => !!opened && planParts().every((x, i) => x === opened![i]);

export async function refreshLibrary(): Promise<void> {
  if (!inTauri) return;
  try {
    useLibrary.getState().set({ lib: await libraryApi.list(), error: null });
  } catch (e) {
    useLibrary.getState().set({ error: String((e as { detail?: string })?.detail ?? e) });
  }
}

/** The mission in the planner as the library filed it at `path`: characters a file name can't have are replaced, so its name and site may differ from what was typed. Null when another plan is there now. */
export function filedAs(path: string): LibraryStore["current"] {
  const { lib, current } = useLibrary.getState();
  if (current?.path !== path) return null;
  // Windows and macOS find "farm a-b" in the folder "Farm A-B": the list has it by the folder's own name.
  const same = path.toLowerCase();
  const m = lib?.missions.find((x) => x.path === path) ?? lib?.missions.find((x) => x.path.toLowerCase() === same);
  return m ? { path: m.path, name: m.name, site: m.site } : null;
}

// ------------------------------------------------------------------ logic

/** Where a mission is: home (slot 0, global frame) or else its first item with a position. */
export function missionAt(items: MissionItem[]): LatLon | null {
  const pos = (i: MissionItem) => (i.x !== 0 || i.y !== 0 ? { lat: i.x, lon: i.y } : null);
  const home = items[0] && items[0].frame === 0 && items[0].command === 16 ? pos(items[0]) : null;
  if (home) return home;
  for (const i of items.slice(1)) {
    // Navigation commands with a place (MAV_CMD 16..31 hold lat/lon in x/y).
    if (i.command >= 16 && i.command <= 31 && i.command !== 20) {
      const p = pos(i);
      if (p) return p;
    }
  }
  return null;
}

/** The logbook site a point is in (inside its radius), nearest first. */
export function siteAt(p: LatLon | null, sites: Site[]): Site | null {
  if (!p) return null;
  let best: Site | null = null;
  let bestD = Infinity;
  for (const s of sites) {
    const d = distanceM(p.lat, p.lon, s.lat, s.lon);
    if (d <= s.radiusM && d < bestD) {
      best = s;
      bestD = d;
    }
  }
  return best;
}

/** The site folder a mission saves to by default: the one it was opened from, else the logbook site it lies in, else none. */
export function defaultSite(items: MissionItem[], sites: Site[], current: LibraryStore["current"]): string {
  if (current) return current.site;
  return siteAt(missionAt(items), sites)?.name ?? "";
}

/** Sites to pick from when saving: library folders and logbook sites, once each (case-insensitive), sorted. */
export function siteChoices(folders: string[], sites: Site[]): string[] {
  const seen = new Map<string, string>();
  for (const n of [...folders, ...sites.map((s) => s.name)]) {
    const k = n.trim().toLowerCase();
    if (k && !seen.has(k)) seen.set(k, n.trim());
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

export interface SiteGroup {
  site: string;
  missions: (LibraryMission & { distM: number | null })[];
}

/**
 * The list as the card shows it: filtered by `query` (name or site), grouped
 * by site. With a reference point (`near`, the vehicle or the plan), groups
 * and missions go nearest first; otherwise sites A-Z and missions newest first.
 * Missions without a site come last.
 */
export function groupMissions(list: LibraryMission[], query: string, near: LatLon | null): SiteGroup[] {
  const q = query.trim().toLowerCase();
  const withD = list
    .filter((m) => !q || m.name.toLowerCase().includes(q) || m.site.toLowerCase().includes(q))
    .map((m) => ({ ...m, distM: near && m.at ? distanceM(near.lat, near.lon, m.at.lat, m.at.lon) : null }));
  const groups = new Map<string, SiteGroup>();
  for (const m of withD) {
    const g = groups.get(m.site) ?? { site: m.site, missions: [] };
    g.missions.push(m);
    groups.set(m.site, g);
  }
  const nearest = (g: SiteGroup) => Math.min(...g.missions.map((m) => m.distM ?? Infinity));
  const byMission = near
    ? (a: SiteGroup["missions"][number], b: SiteGroup["missions"][number]) => (a.distM ?? Infinity) - (b.distM ?? Infinity) || b.modifiedMs - a.modifiedMs
    : (a: SiteGroup["missions"][number], b: SiteGroup["missions"][number]) => b.modifiedMs - a.modifiedMs;
  const out = [...groups.values()];
  for (const g of out) g.missions.sort(byMission);
  out.sort((a, b) => {
    if (!a.site !== !b.site) return a.site ? -1 : 1;
    if (near) {
      const d = nearest(a) - nearest(b);
      if (d && Number.isFinite(d)) return d;
    }
    return a.site.localeCompare(b.site);
  });
  return out;
}
