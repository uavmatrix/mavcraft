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

/** The stream last in front for each vehicle, this session. */
const lastMain = new Map<number, string>();

function mainStream(): string {
  const s = useApp.getState().settings;
  return s.videoAutoStart ? s.videoUrl : "";
}

/** Streams that could show `sysid`'s camera, best first. */
function candidates(): string[] {
  const app = useApp.getState();
  const out: string[] = [];
  const add = (u: string) => {
    if (u && !out.includes(u) && !isStaleLinkVideo(u)) out.push(u);
  };
  // Already playing as a tile: swapping it in starts nothing new.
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
  const last = lastMain.get(sysid);
  const all = candidates();
  if (last && (all.includes(last) || last === mainStream()) && videoOwner(last)?.sysid === sysid) return last;
  return all.find((u) => videoOwner(u)?.sysid === sysid) ?? null;
}

/**
 * Show the active vehicle's camera as the main video, if the main video now
 * comes from another vehicle and the active one has a camera. True when it switched.
 */
export function followActive(sysid: number): boolean {
  const app = useApp.getState();
  if (!app.settings.videoFollowsActive || useLogs.getState().replay) return false;
  const main = mainStream();
  if (!main) return false;
  // Known to come from another vehicle: one in the fleet, or a direct link's
  // drone whose vehicle isn't (no telemetry from it now).
  const owner = videoOwner(main);
  if (!owner || owner.sysid === sysid) return false;
  const cam = cameraFor(sysid);
  if (!cam || cam === main) return false;
  makeMain(cam);
  return true;
}

/** Watch the active vehicle and the main stream. Main window only. Returns a stop function. */
export function startVideoFollow(): () => void {
  let active = useFleet.getState().vehicles.find((v) => v.active)?.sysid ?? null;
  const noteMain = () => {
    const main = mainStream();
    const o = main ? videoOwner(main) : null;
    if (o?.sysid) lastMain.set(o.sysid, main);
  };
  noteMain();
  const offFleet = useFleet.subscribe((f) => {
    const now = f.vehicles.find((v) => v.active)?.sysid ?? null;
    if (now === active) return;
    active = now;
    if (now !== null) followActive(now);
  });
  const offApp = useApp.subscribe((s, prev) => {
    if (s.settings.videoUrl !== prev.settings.videoUrl || s.settings.videoAutoStart !== prev.settings.videoAutoStart) noteMain();
  });
  return () => {
    offFleet();
    offApp();
  };
}

/** For tests. */
export function resetVideoFollow() {
  lastMain.clear();
}
