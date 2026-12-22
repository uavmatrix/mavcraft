// Share a read-only view: a private link anyone can open in a browser to watch
// the map, the shared vehicles and their missions (view.uavmatrix.com). The
// link carries the key in its #fragment, so the relay only ever sees encrypted
// frames. Viewers can't send anything back. See app/src-tauri/src/share.rs and
// crates/mavcraft-share.
import { invoke } from "./vehicleInvoke";
import { create } from "zustand";
import type { MissionItem } from "./core";
import { activeNow, useFleet, vehicleColor, vehicleName } from "./fleet";
import { placedZones, type FenceZone } from "./geofence";
import { isRoutePoint } from "./mission";
import { definePrefs } from "./prefs";
import { autoStep, qualityLevel, setShareVideoLevel, shareVideoKeyFrame, shareVideoLevel, syncShareVideo, wantVideo, type ShareQuality } from "./shareVideo";
import { useApp } from "./store";

export interface ShareShow {
  position: boolean;
  flight: boolean;
  status: boolean;
  mission: boolean;
  home: boolean;
}

export interface MissionPoint {
  seq: number;
  lat: number;
  lon: number;
  alt: number;
}

export interface ShareFence {
  inclusion: boolean;
  ring: [number, number][];
}

export interface ShareOpts {
  title: string;
  show: ShareShow;
  vehicles: number[];
  meta: Record<number, { name: string; color: string }>;
  missions: { sysid: number; points: MissionPoint[]; fences: ShareFence[] }[];
  /** Share the main video too. */
  video: boolean;
  /** MavCraft's map is dark: the viewer's map follows. */
  mapDark: boolean;
}

export type ShareEnded = "stopped" | "expired" | "gone";

export interface ShareStatus {
  live: boolean;
  viewers: number;
  expiresAt: number;
  ended: ShareEnded | null;
  problem: string | null;
  /** Times queued video was dropped because the upload was too slow. */
  videoDrops?: number;
  /** Video the relay dropped over its rate. */
  relayVideoDrops?: number;
  /** Video frames waiting to go out. */
  videoQueue?: number;
}

export interface ShareInfo {
  active: boolean;
  link: string | null;
  status: ShareStatus;
  keep: boolean;
}

/** Lifetimes offered in the drawer, hours. */
export const SHARE_HOURS = [1, 4, 8, 24];

export const useSharePrefs = definePrefs("share", {
  title: "",
  position: true,
  flight: true,
  status: true,
  mission: true,
  /** Off by default: home is often where someone lives. */
  home: false,
  hours: 4,
  maxViewers: 25,
  keep: false,
  /** Share every vehicle; else only `vehicles`. */
  all: true,
  vehicles: [] as number[],
  /** Off by default: video uses the uplink, about 1 Mbit/s while someone watches. */
  video: false,
  /** Auto steps down when the upload can't keep up, and back up after a while. */
  quality: "auto" as ShareQuality,
});

interface ShareState {
  info: ShareInfo | null;
  busy: boolean;
  error: string | null;
  set: (p: Partial<ShareState>) => void;
}

export const useShare = create<ShareState>((set) => ({
  info: null,
  busy: false,
  error: null,
  set: (p) => set(p),
}));

const shareCore = {
  start: (req: { opts: ShareOpts; expiresIn: number; maxViewers: number; keep: boolean }) => invoke<ShareInfo>("share_start", { req }),
  resume: () => invoke<ShareInfo>("share_resume"),
  stop: () => invoke<void>("share_stop"),
  extend: (secs: number) => invoke<ShareInfo>("share_extend", { secs }),
  update: (opts: ShareOpts) => invoke<void>("share_update", { opts }),
  status: () => invoke<ShareInfo>("share_status"),
};

/** Mission items the vehicle flies to (not a camera target), as the viewer gets them. Item 0
 * (home on ArduPilot) is left out, so a mission never gives home away. */
export function missionPoints(items: MissionItem[]): MissionPoint[] {
  return items
    .filter((it, i) => i > 0 && isRoutePoint(it) && Number.isFinite(it.x) && Number.isFinite(it.y))
    .map((it) => ({ seq: it.seq, lat: it.x, lon: it.y, alt: it.z }));
}

/** Fence zones as rings; circles become 36-sided polygons. */
export function fenceRings(zones: FenceZone[]): ShareFence[] {
  return zones
    .filter((z) => z.points.length > 0)
    .map((z) => {
      if (z.kind === "polygon") return { inclusion: z.inclusion, ring: z.points.map((p) => [p.lat, p.lon] as [number, number]) };
      const c = z.points[0];
      const dLat = z.radius / 111_320;
      const dLon = z.radius / (111_320 * Math.max(Math.cos((c.lat * Math.PI) / 180), 0.01));
      const ring: [number, number][] = [];
      for (let i = 0; i < 36; i++) {
        const a = (i / 36) * 2 * Math.PI;
        ring.push([c.lat + dLat * Math.sin(a), c.lon + dLon * Math.cos(a)]);
      }
      return { inclusion: z.inclusion, ring };
    });
}

/** What the drawer's choices mean for the core, from the current app state. */
export function buildOpts(): ShareOpts {
  const p = useSharePrefs.getState();
  const fleet = useFleet.getState().vehicles;
  const meta: ShareOpts["meta"] = {};
  for (const v of fleet) meta[v.sysid] = { name: vehicleName(v.sysid), color: vehicleColor(v.sysid) };
  const active = activeNow();
  const missions: ShareOpts["missions"] = [];
  if (active !== null) {
    const points = missionPoints(useApp.getState().mission);
    // A circle around home shows where home is: only when home itself is shared.
    const fences = fenceRings(placedZones().filter((z) => !z.home || p.home));
    if (points.length || fences.length) missions.push({ sysid: active, points, fences });
  }
  return {
    title: p.title.trim().slice(0, 80),
    show: { position: p.position, flight: p.flight, status: p.status, mission: p.mission, home: p.home },
    vehicles: p.all ? [] : p.vehicles,
    meta,
    missions,
    video: p.video,
    mapDark: useApp.getState().settings.mapDark,
  };
}

/** "2 h 47 m", "12 m", "40 s". */
export function timeLeft(expiresAt: number, nowS = Date.now() / 1000): string {
  const s = Math.max(0, Math.round(expiresAt - nowS));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} m`;
  return `${Math.floor(m / 60)} h ${m % 60} m`;
}

/** Sharing right now: made, not ended. */
export function isSharing(info: ShareInfo | null): boolean {
  return !!info?.active && !info.status.ended;
}

function failed(e: unknown): string {
  const code = (e as { code?: string })?.code;
  return code === "shareBusy" || code === "shareGone" ? code : "shareRelay";
}

async function run<T>(f: () => Promise<T>): Promise<T | null> {
  const s = useShare.getState();
  s.set({ busy: true, error: null });
  try {
    return await f();
  } catch (e) {
    s.set({ error: failed(e) });
    return null;
  } finally {
    useShare.getState().set({ busy: false });
  }
}

export async function startShare() {
  const p = useSharePrefs.getState();
  const info = await run(() => shareCore.start({ opts: buildOpts(), expiresIn: p.hours * 3600, maxViewers: p.maxViewers, keep: p.keep }));
  if (info) useShare.getState().set({ info });
}

export async function stopShare() {
  // Gone here even if the relay can't be reached: it ends the link on its own
  // when MavCraft stops sending (or at the expiry).
  await run(() => shareCore.stop());
  useShare.getState().set({ info: null });
}

export async function extendShare(secs = 3600) {
  const info = await run(() => shareCore.extend(secs));
  if (info) useShare.getState().set({ info });
}

let lastPushed = "";
/** Send the drawer's choices, names and missions when they changed. */
export function pushOpts(force = false) {
  if (!isSharing(useShare.getState().info)) return;
  const opts = buildOpts();
  const key = JSON.stringify(opts);
  if (!force && key === lastPushed) return;
  lastPushed = key;
  void shareCore.update(opts).catch(() => {});
}

let bridged = false;
/** Pick up a kept link after a restart and keep the status fresh. Safe to call often. */
export function startShareBridge() {
  if (bridged) return;
  bridged = true;
  void shareCore
    .resume()
    .then((info) => {
      if (info.active) {
        useShare.getState().set({ info });
        pushOpts(true);
      }
    })
    .catch(() => {});
  // Video runs only while someone watches; a new viewer gets a key frame at once.
  let viewers = 0;
  useShare.subscribe((s) => {
    const n = isSharing(s.info) ? (s.info?.status.viewers ?? 0) : 0;
    if (n > viewers) shareVideoKeyFrame();
    viewers = n;
    void syncShareVideo(wantVideo(isSharing(s.info), useSharePrefs.getState().video, n));
  });
  let quality: ShareQuality | null = null;
  let drops = 0;
  let relayDrops = 0;
  let good = 0;
  useSharePrefs.subscribe((p) => {
    if (p.quality !== quality) {
      quality = p.quality;
      good = 0;
      setShareVideoLevel(qualityLevel(p.quality));
    }
    const info = useShare.getState().info;
    void syncShareVideo(wantVideo(isSharing(info), p.video, info?.status.viewers ?? 0));
  });
  quality = useSharePrefs.getState().quality;
  setShareVideoLevel(qualityLevel(quality));
  setInterval(() => {
    // Streams opened or closed since: start or stop their encoders.
    const info = useShare.getState().info;
    // Auto quality: follow how well the upload keeps up.
    const st = info?.status;
    if (st) {
      const d = st.videoDrops ?? 0;
      const r = st.relayVideoDrops ?? 0;
      // Video was dropped here or at the relay: every stream starts again at a
      // key frame (viewers skip a camera's frames after a gap until one comes).
      const dropped = d > drops || r > relayDrops;
      if (dropped) shareVideoKeyFrame();
      const behind = dropped || (st.videoQueue ?? 0) > 30;
      drops = d;
      relayDrops = r;
      if (useSharePrefs.getState().quality === "auto" && st.viewers > 0) {
        const next = autoStep(shareVideoLevel(), behind, good);
        good = next.good;
        setShareVideoLevel(next.level);
      }
    }
    void syncShareVideo(wantVideo(isSharing(info), useSharePrefs.getState().video, info?.status.viewers ?? 0));
    if (!info?.active) return;
    void shareCore
      .status()
      .then((info) => useShare.getState().set({ info: info.active ? info : null }))
      .catch(() => {});
    pushOpts();
  }, 2000);
}
