// The main video follows the active vehicle. The HUD always draws the active
// vehicle, so when another vehicle becomes active (one click on the map or in
// Fleet), the video under the HUD switches to that vehicle's camera too.
//
// Only a main stream that is known to come from another vehicle is replaced:
// a capture device, the terrain view or a stream nobody can tell the owner of
// stays, and video the user stopped is not started. A vehicle without a camera
// leaves the old video in place; the title bar's HUD chip says the HUD shows
// another vehicle than the video, and that this one has no camera. A pinned HUD keeps the active vehicle where
// it is, so nothing switches then either.
//
// The camera last shown for a vehicle wins, so a drone with two cameras comes
// back on the one that was in front.
import { useFleet } from "./fleet";
import { useLogs } from "./logs";
import { useApp } from "./store";
import { isStaleLinkVideo, useUavlink } from "./uavlink";
import { videoOwner } from "./videoOwner";
import { makeMain } from "./video";
import { parseCapture } from "./capture";

/** The stream last in front for each vehicle, this session. */
const lastMain = new Map<number, string>();
/** A vehicle that became active before any camera of it was known: tried again when cameras turn up. */
let pending: number | null = null;
/** Set while this module changes the main stream, so that change isn't taken for the user's own pick. */
let switching = false;

function mainStream(): string {
  const s = useApp.getState().settings;
  return s.videoAutoStart ? s.videoUrl : "";
}

/** A stream this can't show under the HUD: open in its own window, or a direct link port that closed. */
function unusable(url: string): boolean {
  return useApp.getState().detached.includes(url) || isStaleLinkVideo(url);
}

/** Streams that could show a vehicle's camera, best first. Capture devices are only ever the user's own pick. */
function candidates(): string[] {
  const app = useApp.getState();
  const out: string[] = [];
  const add = (u: string) => {
    if (u && !out.includes(u) && !unusable(u) && !parseCapture(u)) out.push(u);
  };
  // Already on screen as a tile: it moves to the main view.
  for (const t of app.settings.videoTiles) add(t.url);
  // Cameras of direct links that send now, then the rest of them.
  for (const l of useUavlink.getState().links) l.videoUrls.forEach((u, i) => l.camerasActive?.[i] !== false && add(u));
  for (const l of useUavlink.getState().links) l.videoUrls.forEach(add);
  for (const v of app.videoSources) if (v.kind !== "capture") add(v.url);
  for (const u of app.settings.recentVideo) add(u);
  return out;
}

/** The camera to show for `sysid`, or null when none is known. */
export function cameraFor(sysid: number): string | null {
  // The one last in front for it, even after it has left the recent list.
  const last = lastMain.get(sysid);
  if (last && !unusable(last) && videoOwner(last)?.sysid === sysid) return last;
  return candidates().find((u) => videoOwner(u)?.sysid === sysid) ?? null;
}

/**
 * Show the active vehicle's camera as the main video, if the main video now
 * comes from another vehicle and the active one has a camera. True when it switched.
 */
export function followActive(sysid: number): boolean {
  const app = useApp.getState();
  if (!app.settings.videoFollowsActive || useLogs.getState().replay) return false;
  const main = mainStream();
  // No video, or video in its own window: nothing under the HUD to change.
  if (!main || app.detached.includes(main)) return false;
  // A capture device stays, even one the user tied to a vehicle.
  if (parseCapture(main)) return false;
  // Known to come from another vehicle: one in the fleet, or a direct link's
  // drone whose vehicle isn't (no telemetry from it now).
  const owner = videoOwner(main);
  if (!owner || owner.sysid === sysid) return false;
  const cam = cameraFor(sysid);
  if (!cam || cam === main) return false;
  // Moving streams restarts them: never split a recording behind the user's back.
  if (app.recording[main] || app.recording[cam]) return false;
  switching = true;
  try {
    makeMain(cam);
  } finally {
    switching = false;
  }
  return true;
}

/** Watch the active vehicle and the main stream. Main window only. Returns a stop function. */
export function startVideoFollow(): () => void {
  let active = useFleet.getState().vehicles.find((v) => v.active)?.sysid ?? null;
  let count = useFleet.getState().vehicles.length;
  const noteMain = () => {
    const main = mainStream();
    const o = main ? videoOwner(main) : null;
    if (o?.sysid) lastMain.set(o.sysid, main);
  };
  const tryPending = () => {
    if (pending === null) return;
    const now = useFleet.getState().vehicles.find((v) => v.active)?.sysid ?? null;
    if (now !== pending) pending = null;
    else if (cameraFor(now)) {
      pending = null;
      followActive(now);
    }
  };
  noteMain();
  const offFleet = useFleet.subscribe((f) => {
    const now = f.vehicles.find((v) => v.active)?.sysid ?? null;
    // A vehicle joining can tell whose camera the main stream is: note it before switching away.
    if (f.vehicles.length !== count || now !== active) noteMain();
    count = f.vehicles.length;
    if (now === active) return tryPending();
    active = now;
    pending = null;
    if (now !== null && !followActive(now) && !cameraFor(now)) pending = now;
  });
  // Cameras of a direct link can turn up a moment after its vehicle became active.
  const offLinks = useUavlink.subscribe((s, prev) => s.links !== prev.links && tryPending());
  const offApp = useApp.subscribe((s, prev) => {
    if (s.videoSources !== prev.videoSources) tryPending();
    if (s.settings.videoUrl !== prev.settings.videoUrl || s.settings.videoAutoStart !== prev.settings.videoAutoStart) {
      // The user picked a stream: that wins over a switch still waiting for cameras.
      if (!switching) pending = null;
      noteMain();
    }
  });
  return () => {
    offFleet();
    offLinks();
    offApp();
  };
}

/** For tests. */
export function resetVideoFollow() {
  lastMain.clear();
  pending = null;
}
