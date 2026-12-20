// 3D view settings and the small pure helpers around it: where terrain and
// buildings come from, the user's own keys (kept in the OS keychain), this
// month's use of paid services, and the camera modes.
//
// The default needs no account: the map the user already picked is draped
// over the free elevation tiles the app already uses for the terrain profile.
// Buildings need the user's own Cesium ion token (OSM buildings) or Google
// Maps Platform key (Photorealistic 3D Tiles, billed to the user by Google).
import { invoke } from "./vehicleInvoke";
import { create } from "zustand";
import { inTauri } from "./core";
import { definePrefs } from "./prefs";

export type Terrain3D = "aws" | "cesium";
export type Buildings3D = "none" | "osm" | "google";
export type Camera3D = "free" | "follow" | "chase" | "pilot" | "top";
export type KeyId = "cesium" | "google";

export const TERRAINS: Terrain3D[] = ["aws", "cesium"];
export const BUILDINGS: Buildings3D[] = ["none", "osm", "google"];
export const CAMERAS: Camera3D[] = ["free", "follow", "chase", "pilot", "top"];
export const KEY_IDS: KeyId[] = ["cesium", "google"];

export const useMap3d = definePrefs("map3d", {
  /** The Fly map shows 3D. */
  fly: false,
  /** The Plan map shows 3D. */
  plan: false,
  camera: "follow" as Camera3D,
  terrain: "aws" as Terrain3D,
  buildings: "none" as Buildings3D,
  /** Terrain heights drawn this many times higher (heights in numbers stay true). */
  exaggeration: 1,
  /** Warn when this month's Google sessions pass 80 % of the limit below. */
  warnUsage: true,
  /** The user's own monthly Google session budget. */
  googleMonthlyLimit: 1000,
});

/** What a terrain or buildings source needs. */
export function needsKey(src: Terrain3D | Buildings3D): KeyId | null {
  if (src === "cesium" || src === "osm") return "cesium";
  if (src === "google") return "google";
  return null;
}

/** Google's tiles carry their own terrain: the globe is hidden under them. */
export const replacesTerrain = (b: Buildings3D) => b === "google";

// ------------------------------------------------------------ keys

/** The keys, once read from the keychain. The UI needs them to ask the services for tiles. */
export const useKeys = create<{ keys: Partial<Record<KeyId, string>>; loaded: boolean; stored: Partial<Record<KeyId, "keychain" | "session">> }>(() => ({
  keys: {},
  loaded: false,
  stored: {},
}));

/** Outside the app (a plain browser while developing) keys live for this tab only. */
const memory: Partial<Record<KeyId, string>> = {};

/** Changed (to a new number, never the key) whenever a key is saved or removed,
 *  so every open window reads the keychain again. */
const KEYS_REV = "mavcraft.map3dKeysRev";

export async function loadKeys(force = false) {
  if (useKeys.getState().loaded && !force) return;
  const keys: Partial<Record<KeyId, string>> = {};
  for (const id of KEY_IDS) {
    const v = inTauri ? await invoke<string | null>("map3d_key_get", { id }).catch(() => null) : (memory[id] ?? null);
    if (v) keys[id] = v;
  }
  useKeys.setState({ keys, loaded: true });
}

/** Save a key (empty removes it). */
export async function saveKey(id: KeyId, value: string) {
  const v = value.trim();
  let where: "keychain" | "session" = "keychain";
  if (inTauri) where = await invoke<"keychain" | "session">("map3d_key_set", { id, value: v });
  else if (v) memory[id] = v;
  else delete memory[id];
  const st = useKeys.getState();
  const keys = { ...st.keys };
  if (v) keys[id] = v;
  else delete keys[id];
  useKeys.setState({ keys, stored: { ...st.stored, [id]: where } });
  try {
    localStorage.setItem(KEYS_REV, String(Date.now()));
  } catch {
    /* storage unavailable: other windows pick it up when reopened */
  }
}

// Another window (the map pop-out, say) saved or removed a key.
globalThis.addEventListener?.("storage", (e: StorageEvent) => {
  if (e.key === KEYS_REV) void loadKeys(true);
});

/** Shown in place of a saved key: the start and the end, the rest dotted out. */
export function maskKey(k: string): string {
  if (k.length <= 12) return "•".repeat(k.length);
  return `${k.slice(0, 8)}${"•".repeat(10)}${k.slice(-3)}`;
}

/** A URL that answers 200 only for a working key. */
export function keyTestUrl(id: KeyId, key: string): string {
  const k = encodeURIComponent(key.trim());
  // Asset 1 is Cesium World Terrain, open to every ion account.
  if (id === "cesium") return `https://api.cesium.com/v1/assets/1/endpoint?access_token=${k}`;
  return `https://tile.googleapis.com/v1/3dtiles/root.json?key=${k}`;
}

export type KeyTest = "ok" | "bad" | "offline";

export async function testKey(id: KeyId, key: string, fetcher: typeof fetch = fetch): Promise<KeyTest> {
  try {
    const r = await fetcher(keyTestUrl(id, key));
    if (r.ok) return "ok";
    return r.status === 401 || r.status === 403 || r.status === 400 ? "bad" : "offline";
  } catch {
    return "offline";
  }
}

// ------------------------------------------------------------ use this month

/** Calendar month, as "2026-12". */
export const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;

export interface Usage {
  month: string;
  /** Google 3D Tiles sessions started (each lasts up to 3 h). */
  google: number;
  /** Times the Cesium ion buildings or terrain were loaded. */
  ion: number;
}

export const useUsage = definePrefs("map3dUsage", { month: "", google: 0, ion: 0 } as Usage);

/** This month's use: a new month starts at zero. */
export function currentUsage(u: Usage, now = new Date()): Usage {
  const m = monthKey(now);
  return u.month === m ? u : { month: m, google: 0, ion: 0 };
}

/** One more Google session or Cesium ion load this month. */
export function countUse(kind: "google" | "ion", now = new Date()) {
  const u = currentUsage(useUsage.getState(), now);
  useUsage.getState().set({ ...u, [kind]: u[kind] + 1 });
}

/** Past 80 % of the user's own monthly budget. */
export function nearLimit(used: number, limit: number): boolean {
  return limit > 0 && used >= limit * 0.8;
}

// ------------------------------------------------------------ camera

/** Where a camera mode looks from, around the vehicle: heading and pitch in
 *  degrees (pitch negative is looking down) and the distance in metres. Free
 *  and Follow keep what the user set, so they return null. */
export function cameraOffset(mode: Camera3D, vehicleHeading: number, groundspeed: number): { heading: number; pitch: number; range: number } | null {
  switch (mode) {
    case "chase":
      // Further back when fast, so the next stretch stays in view.
      return { heading: vehicleHeading, pitch: -18, range: Math.min(220, 70 + groundspeed * 4) };
    case "top":
      return { heading: 0, pitch: -89.9, range: 600 };
    default:
      return null;
  }
}

/** Pilot view: from the vehicle, looking where it points, a little down. */
export function pilotView(heading: number, pitch: number): { heading: number; pitch: number } {
  return { heading, pitch: Math.max(-60, Math.min(30, pitch - 8)) };
}

/** Tilt shown next to the compass: 0° looks straight down, 90° at the horizon. */
export const tiltDeg = (cameraPitchRad: number) => Math.round(90 + (cameraPitchRad * 180) / Math.PI);

/**
 * The shown 3D view, for DOM overlays that live outside the lazy Cesium chunk
 * (the Plan cursor info box): what is under a screen point, and a ping on
 * every camera move. Empty while no 3D view is shown.
 */
export const view3d = {
  pick: null as ((clientX: number, clientY: number) => { lat: number; lon: number; amsl: number | null } | null) | null,
  moved: new Set<() => void>(),
  /** Each 3D map shown: move its camera over a place (same distance and angle). */
  focus: new Set<(lat: number, lon: number) => void>(),
};

/**
 * Show a place on the maps in this window: the 2D map pans there, and a 3D
 * map shown over it moves its camera there (the 2D map under it is hidden).
 */
export function focusMap(lat: number, lon: number, panTo: (at: [number, number]) => void) {
  panTo([lat, lon]);
  for (const f of view3d.focus) f(lat, lon);
}
