// Find on the map: click a spot in a video and get where that is on the
// ground. The core follows the ray from the gimbal's reported attitude and
// the camera's field of view down to the elevation tiles (video_point.rs,
// checked against ArduPilot's own camera ground point in SITL). The spot is
// drawn on every map, and the map menu opens on it (fly there, orbit, point
// the camera, POI ...).
import i18n from "../i18n";
import { errorText } from "./actions";
import { core, type NoVideoPoint, type VideoPoint } from "./core";
import { vehicleName } from "./fleet";
import { useMapTools, type VideoSpot } from "./mapTools";
import { refOf, usePayload } from "./payload";
import { useApp } from "./store";
import { aimParts, fovFor, setTapAimBinding } from "./tapAim";
import { fmtDist } from "./fleetPlan";

/** The spot found from a video: an orange target ring with a centre dot. */
export const VIDEO_SPOT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="8" fill="none" stroke="#0a0a0a" stroke-width="4"/><circle cx="12" cy="12" r="8" fill="none" stroke="#f97316" stroke-width="2.2"/><path d="M12 1v5M12 18v5M1 12h5M18 12h5" stroke="#f97316" stroke-width="2"/><circle cx="12" cy="12" r="2.2" fill="#f97316" stroke="#0a0a0a" stroke-width="1"/></svg>`;

/** The tooltip for a video spot. */
export function videoSpotLabel(v: VideoSpot): string {
  const t = i18n.t.bind(i18n);
  const spread = v.spread !== null ? ` · ${t("video.locate.spread", { v: fmtDist(v.spread) })}` : "";
  return `${t("video.locate.fromVideo")}${spread}\n${v.lat.toFixed(6)}, ${v.lon.toFixed(6)}`;
}

/** The spot kept for the maps, from a found point. */
export function spotFrom(p: VideoPoint, sysid: number, now = Date.now()): VideoSpot {
  return { lat: p.lat, lon: p.lon, amsl: p.ground_amsl, spread: p.spread_m, dist: p.dist_m, sysid, at: now };
}

/** The toast text when no point is found. */
export function whyText(why: NoVideoPoint): string {
  return i18n.t(`video.locate.why.${why}`);
}

/** Bumped per lookup: a slower, older answer never replaces a newer click's. */
let lookup = 0;

/**
 * Find spot `x`, `y` (-1..1 from the centre) of stream `url`'s picture
 * (aspect `aspect`) on the ground. On success the spot goes on the maps and
 * the map menu opens at `screen`. Says why in a toast when it can't.
 */
export async function locateFrom(url: string, x: number, y: number, aspect: number, screen: { x: number; y: number }): Promise<VideoSpot | null> {
  const b = useApp.getState().settings.videoTapAim[url];
  const parts = aimParts(b, usePayload.getState().view);
  const warn = (text: string) => (useApp.getState().toast("warn", text), null);
  if (!b || !parts.ok) {
    if (!b || parts.ok || parts.why === "off") return null;
    return warn(i18n.t(`video.locate.${parts.why}`, { name: vehicleName(b.sysid) }));
  }
  const { gimbal, camera } = parts;
  if (gimbal.pitch === null) return warn(whyText("no_attitude"));
  if (!b.gimbal || (!b.camera && camera)) setTapAimBinding(url, { gimbal: refOf(gimbal), camera: camera ? refOf(camera) : null });
  const { hfov, vfov } = fovFor(camera, b.fov, aspect);
  const mine = ++lookup;
  let a;
  try {
    a = await core.videoPoint(b.sysid, refOf(gimbal), x, y, hfov, vfov);
  } catch (e) {
    if (mine === lookup) useApp.getState().toast("error", errorText(e));
    return null;
  }
  if (mine !== lookup) return null;
  if (a.result === "not_found") return warn(whyText(a.why));
  // The answer is for the vehicle shown then; if another one is shown by now, it may not be this video's.
  if (usePayload.getState().view?.sysid !== b.sysid) return warn(i18n.t("video.locate.otherVehicle", { name: vehicleName(b.sysid) }));
  const spot = spotFrom(a, b.sysid);
  useMapTools.getState().set({
    videoSpot: spot,
    menu: { x: screen.x, y: screen.y, lat: spot.lat, lon: spot.lon, amsl: spot.amsl, video: { spread: spot.spread, dist: spot.dist } },
  });
  return spot;
}
