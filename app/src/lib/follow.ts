// Your position (the ground station's), follow-me and antenna trackers: the
// saved settings, the live overview the core reports, and the small pure
// helpers the panels and the map use.
import { create } from "zustand";
import { core, inTauri, type FollowOverview, type FollowSettings, type FollowStatus, type GroundSource, type GroundStatus, type Placement, type TrackerView } from "./core";
import { definePrefs } from "./prefs";
import { guarded } from "./safety";
import { bearingDeg } from "./geo";
import { isMobile } from "./device";

export const useFollowPrefs = definePrefs("follow", {
  /** Where your position comes from; "off" reads nothing. */
  source: "off" as "off" | "serial" | "tcp" | "udp" | "device",
  serialPort: "",
  baud: 9600,
  tcpHost: "",
  tcpPort: 50000,
  /** 10110 is the usual NMEA-over-network port. */
  udpPort: 10110,
  placement: "behind" as Placement,
  distance: 10,
  height: 20,
  faceMe: true,
  lostAfter: 3,
});

type Prefs = ReturnType<typeof useFollowPrefs.getState>;

/** The core's source for the saved settings, or null when off or something is missing. */
export function sourceFrom(p: Pick<Prefs, "source" | "serialPort" | "baud" | "tcpHost" | "tcpPort" | "udpPort">): GroundSource | null {
  const port = (n: number) => Number.isInteger(n) && n > 0 && n < 65536;
  switch (p.source) {
    case "serial":
      // A phone has no serial ports, and its settings may come from a desktop.
      return p.serialPort && !isMobile ? { kind: "serial", port: p.serialPort, baud: p.baud } : null;
    case "tcp":
      return p.tcpHost.trim() && port(p.tcpPort) ? { kind: "tcp", host: p.tcpHost.trim(), port: p.tcpPort } : null;
    case "udp":
      return port(p.udpPort) ? { kind: "udp", port: p.udpPort } : null;
    case "device":
      return { kind: "device" };
    default:
      return null;
  }
}

export function settingsFrom(p: Pick<Prefs, "placement" | "distance" | "height" | "faceMe" | "lostAfter">): FollowSettings {
  return { placement: p.placement, distance: p.distance, height: p.height, faceMe: p.faceMe, lostAfter: p.lostAfter };
}

const EMPTY: FollowOverview = {
  ground: { state: "off", source: null, fix: null, sentences: 0, badChecksum: 0 },
  follow: { state: "off", sysid: null, settings: null, target: null, distance: null, sent: 0 },
  trackers: [],
};

/** The live overview, polled while the app runs (faster while something is going on). */
export const useFollow = create<{
  o: FollowOverview;
  /** The follow-me popover: which vehicle, and where on screen. */
  pop: { sysid: number; x: number; y: number } | null;
  /** The tracker popover. */
  trackerPop: { sysid: number; x: number; y: number } | null;
  /** The tracker Setup › Antenna tracker shows (picked there or from the fleet popover). */
  setupTracker: number | null;
  set: (p: Partial<{ pop: { sysid: number; x: number; y: number } | null; trackerPop: { sysid: number; x: number; y: number } | null; setupTracker: number | null }>) => void;
}>((set) => ({ o: EMPTY, pop: null, trackerPop: null, setupTracker: null, set: (p) => set(p) }));

/** Something to keep an eye on: poll 4 times a second instead of once. */
export function busy(o: FollowOverview): boolean {
  return o.ground.state !== "off" || o.trackers.length > 0 || o.follow.state === "following" || o.follow.state === "starting";
}

let started = false;
let geoWatch: number | null = null;

async function poll() {
  try {
    useFollow.setState({ o: await core.followOverview() });
  } catch {
    /* not in the app (tests, browser preview) */
  }
}

/** Start polling; the main window (`apply`) also starts the saved source. Once per window. */
export function startFollowBridge(apply: boolean): () => void {
  if (started || !inTauri) return () => {};
  started = true;
  let stop = false;
  const loop = async () => {
    while (!stop) {
      await poll();
      await new Promise((r) => setTimeout(r, busy(useFollow.getState().o) ? 250 : 1000));
    }
  };
  void loop();
  if (apply) void applySource().catch(() => {});
  return () => {
    stop = true;
    started = false;
  };
}

/** Push the saved source to the core (and start or stop the computer's location). */
export async function applySource(): Promise<void> {
  const src = sourceFrom(useFollowPrefs.getState());
  await core.groundSource(src);
  watchDevice(src?.kind === "device");
  await poll();
}

/**
 * A position of this device that may be further off than this isn't used, m. On
 * Android and iOS the user can allow only an approximate one, which is off by
 * kilometres, and a computer without Wi-Fi may only know the town.
 */
const MAX_DEVICE_ERROR_M = 100;

/** The computer's location service feeds the core while the source is "device". */
function watchDevice(on: boolean) {
  const g = globalThis.navigator?.geolocation;
  if (geoWatch !== null && g) g.clearWatch(geoWatch);
  geoWatch = null;
  if (!on || !g) return;
  geoWatch = g.watchPosition(
    (p) => {
      const c = p.coords;
      // Not sent on: follow-me would fly there. It ends as for a lost position.
      if (c.accuracy > MAX_DEVICE_ERROR_M) return useDeviceError.setState({ error: "inaccurate" });
      useDeviceError.setState({ error: null });
      void core.groundPush({
        lat: c.latitude,
        lon: c.longitude,
        altMsl: c.altitude,
        accuracy: c.accuracy,
        speed: c.speed,
        course: c.heading !== null && Number.isFinite(c.heading) ? c.heading : null,
      });
    },
    (e) => useDeviceError.setState({ error: e.code === 1 ? "denied" : "unavailable" }),
    { enableHighAccuracy: true, maximumAge: 1000 },
  );
  useDeviceError.setState({ error: null });
}

/** Why the computer's location service gives nothing that can be used, if it doesn't. */
export const useDeviceError = create<{ error: "denied" | "unavailable" | "inaccurate" | null }>(() => ({ error: null }));

/** The i18n key for a text about this device: a phone has a GPS of its own, so it gets other words than a computer. */
export const deviceKey = (key: string) => (isMobile ? `${key}Mobile` : key);
/** The i18n key under `follow.source` and `follow.sourceHelp`. */
export const sourceKey = (kind: string) => (kind === "device" ? deviceKey(kind) : kind);

// ------------------------------------------------------------------ follow-me

/**
 * Start `sysid` following you. Always asks first: it switches an armed,
 * flying vehicle to `mode` (its `commands.follow.mode`) and moves it.
 */
export function startFollowing(sysid: number, name: string, mode: string, armed: boolean): Promise<boolean> {
  const s = settingsFrom(useFollowPrefs.getState());
  return guarded({ kind: "follow", name, mode }, armed, () => core.followStart(sysid, s).then(poll));
}

export async function stopFollowing(): Promise<void> {
  await core.followStop();
  await poll();
}

/** Save follow settings and, while following, send them at once. */
export function changeSettings(p: Partial<Pick<Prefs, "placement" | "distance" | "height" | "faceMe" | "lostAfter">>) {
  useFollowPrefs.getState().set(p);
  const st = useFollow.getState().o.follow.state;
  if (st === "following" || st === "starting") void core.followSettings(settingsFrom(useFollowPrefs.getState()));
}

/** The vehicle following you now, if any. */
export function followingSysid(f: FollowStatus): number | null {
  return f.state === "following" || f.state === "starting" ? f.sysid : null;
}

/** Your position is good enough to follow: a fix, fresh within `lostAfter`. */
export function groundUsable(g: GroundStatus, lostAfterS: number): boolean {
  return !!g.fix && g.fix.ageMs < lostAfterS * 1000;
}

/** i18n key (under `follow.stop.`) and values for why following stopped, or null. */
export function stopText(f: FollowStatus): { key: string; vars?: Record<string, unknown> } | null {
  if (f.state !== "stopped") return null;
  switch (f.reason) {
    case "modeChanged":
      return { key: "modeChanged", vars: { mode: f.mode } };
    case "otherCommand":
      return { key: "otherCommand", vars: { command: f.command } };
    case "positionLost":
      return { key: f.hold ? "positionLostHold" : "positionLost", vars: { mode: f.hold } };
    case "tooFar":
      return { key: f.hold ? "tooFarHold" : "tooFar", vars: { mode: f.hold } };
    case "error":
      return { key: "error", vars: { detail: f.detail } };
    default:
      return { key: f.reason };
  }
}

// ------------------------------------------------------------------ trackers

/** The tracker's pointing error (larger of yaw and pitch), or null. */
export function pointingError(t: TrackerView): number | null {
  if (t.yawError === null && t.pitchError === null) return null;
  return Math.max(t.yawError ?? 0, t.pitchError ?? 0);
}

export type TrackerState = "lost" | "stopped" | "noTarget" | "searching" | "tracking";

/** One word for a tracker's state, as the row badge shows it. */
export function trackerState(t: TrackerView): TrackerState {
  if (t.lost) return "lost";
  if (t.mode !== "AUTO") return "stopped";
  if (t.target === null) return "noTarget";
  // A tracker that hears nothing new of its vehicle points at the last place it was.
  const fed = t.forwardAgeMs === null ? t.distance !== null && t.distance > 0 : t.forwardAgeMs < 3000;
  return fed ? "tracking" : "searching";
}

/** Bearing from the tracker to a point, for the map's beam when the tracker hasn't said. */
export function beamBearing(t: TrackerView, to: { lat: number; lon: number } | null): number | null {
  if (t.yaw !== null) return t.yaw;
  if (to && t.hasPosition) return bearingDeg(t.lat, t.lon, to.lat, to.lon);
  return null;
}
