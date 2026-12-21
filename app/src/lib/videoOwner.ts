// Which vehicle a video stream comes from, so every video (the HUD video, the
// small tiles, windows of their own, menus) can say so: "DF3 · Camera 1" with
// a dot in the vehicle's map colour. The URL is only ever secondary.
//
// In order: the vehicle the user picked for the stream; a camera of a UAVcast
// direct link (that link's drone); a stream whose sender address is the
// address of a vehicle's link; the only vehicle there is. A name the user gave
// the stream names the camera part.
import i18n from "../i18n";
import { useFleet, vehicleColor, vehicleMetaOf, vehicleName } from "./fleet";
import { useApp } from "./store";
import { droneName, useUavlink, UAVLINK_PREFIX } from "./uavlink";
import { cleanLinkName } from "./linkNames";
import { parseCapture } from "./capture";
import { isSynthView } from "./synthView";
import { isSimLink } from "./simLinks";

export type OwnerHow = "user" | "link" | "address" | "only";

export interface VideoOwner {
  /** The vehicle, when it is in the fleet now. */
  sysid: number | null;
  /** The vehicle's name as shown everywhere else ("DF3"). */
  name: string;
  /** Its map colour, or null when the vehicle isn't in the fleet now. */
  color: string | null;
  how: OwnerHow;
}

/** "Not from a vehicle": the user said this stream belongs to none. */
export const NO_VEHICLE = 0;

/** The address in a URL ("192.168.1.20"), without port; null for any-address, loopback or none. */
export function hostOf(url: string): string | null {
  // Vehicle links come as the core writes them, without "//": tcpout:host:port, udpout:host:port, udpin:bind:port.
  const link = /^(?:tcpout|tcp|udpout|udpin):(?!\/\/)(\[[^\]]+\]|[^:/]+):\d+$/i.exec(url);
  const m = link ?? /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?(\[[^\]]+\]|[^:/?#]+)/i.exec(url);
  if (!m) return null;
  const h = m[1].replace(/^\[|\]$/g, "").toLowerCase();
  if (!h || h === "0.0.0.0" || h === "::" || h === "localhost" || h.startsWith("127.") || h === "::1") return null;
  return h;
}

/** The address a stream's picture comes from: its host, a sender it is pinned to, or the sender shown now. */
export function streamAddress(url: string): string | null {
  const from = /[?&]from=([^&#]+)/i.exec(url)?.[1];
  if (from) return hostOf(`x://${decodeURIComponent(from)}`);
  const shown = useApp.getState().videoSenders[url]?.shown;
  if (shown) return hostOf(`x://${shown}`);
  return hostOf(url);
}

/** The vehicle's own colour, as its row in the fleet list and its icon on the map show it. It stays the same when another vehicle becomes active. */
export function mapColor(sysid: number): string {
  return vehicleColor(sysid);
}

function ofVehicle(sysid: number, how: OwnerHow): VideoOwner {
  return { sysid, name: vehicleName(sysid), color: mapColor(sysid), how };
}

/**
 * What names and vehicle picks are kept by. A direct link gets new local ports
 * each time it opens, so its cameras go by drone and number instead of URL.
 */
export function streamKey(url: string): string {
  for (const l of useUavlink.getState().links) {
    const i = l.videoUrls.indexOf(url);
    if (i >= 0) return `${UAVLINK_PREFIX}${l.id}#${i + 1}`;
  }
  return url;
}

/** Which vehicle `url` shows, or null when that can't be told. */
export function videoOwner(url: string, o: { ignorePick?: boolean } = {}): VideoOwner | null {
  if (!url || isSynthView(url)) return null;
  const settings = useApp.getState().settings;
  const vehicles = useFleet.getState().vehicles;
  const picked = o.ignorePick ? undefined : settings.videoVehicle?.[streamKey(url)];
  if (picked === NO_VEHICLE) return null;
  if (picked !== undefined) {
    if (vehicles.some((v) => v.sysid === picked)) return ofVehicle(picked, "user");
    // Not here now: still named as the user said.
    const meta = vehicleMetaOf(picked, settings.vehicleMeta);
    return { sysid: null, name: meta?.name || i18n.t("fleet.vehicle") + ` ${picked}`, color: meta?.color ?? null, how: "user" };
  }
  // A capture device (HDMI/USB receiver) is only ever tied to a vehicle by the user.
  if (parseCapture(url)) return null;
  // A camera of a direct link: that link's drone.
  for (const l of useUavlink.getState().links) {
    if (!l.videoUrls.includes(url)) continue;
    const on = vehicles.filter((v) => v.link === `${UAVLINK_PREFIX}${l.id}`);
    if (on.length === 1) return ofVehicle(on[0].sysid, "link");
    return { sysid: null, name: droneName(l.id), color: null, how: "link" };
  }
  // Sent from the same address as a vehicle's link.
  const addr = streamAddress(url);
  if (addr) {
    const on = vehicles.filter((v) => hostOf(v.link) === addr);
    if (on.length === 1) return ofVehicle(on[0].sysid, "address");
  }
  // Only one vehicle: a stream with nothing else to go by is its camera.
  // Never a built-in simulator: it has no camera, so a stream is a real drone's.
  if (vehicles.length === 1 && !/^demo:/i.test(url) && !vehicles[0].sim && !isSimLink(vehicles[0].link)) return ofVehicle(vehicles[0].sysid, "only");
  return null;
}

/** The camera part of a stream's name: the user's name for it, else "Camera N" of a direct link. */
export function cameraName(url: string): string | null {
  const own = useApp.getState().settings.videoNames?.[streamKey(url)];
  if (own) return own;
  for (const l of useUavlink.getState().links) {
    const i = l.videoUrls.indexOf(url);
    if (i >= 0) return i18n.t("videoName.camera", { n: i + 1 });
  }
  return null;
}

/** Name a stream ("Belly cam"); empty takes the name away. */
export function setVideoName(url: string, name: string) {
  const app = useApp.getState();
  const n = cleanLinkName(name);
  const key = streamKey(url);
  const names = { ...(app.settings.videoNames ?? {}) };
  if (n) names[key] = n;
  else delete names[key];
  app.setSettings({ videoNames: names });
}

/** Say which vehicle a stream comes from: a sysid, NO_VEHICLE, or null to work it out again. */
export function setVideoVehicle(url: string, sysid: number | null) {
  const app = useApp.getState();
  const key = streamKey(url);
  const { [key]: _, ...rest } = app.settings.videoVehicle ?? {};
  app.setSettings({ videoVehicle: sysid === null ? rest : { ...rest, [key]: sysid } });
}

/**
 * A stream as people read it: "DF3 · Camera 1", "DF1 · UDP 5600", "DF1 · RTSP cam", "Belly cam".
 * Null when there is nothing better than its URL.
 */
export function videoTitle(url: string): string | null {
  const owner = videoOwner(url);
  const cam = cameraName(url);
  if (owner) {
    // Without a camera name, the stream's port or path: several RTSP streams
    // of one vehicle must not all read just "DF1".
    const extra = cam ?? streamPart(url);
    return extra ? `${owner.name} · ${extra}` : owner.name;
  }
  return cam;
}

/** "UDP 5600" for a UDP/RTP stream, to tell a vehicle's streams apart. */
function udpPort(url: string): string | null {
  const p = /^(?:udp|rtp):\/\/[^/?#]*?:(\d+)/i.exec(url)?.[1];
  return p ? i18n.t("videoName.udpPort", { port: p }) : null;
}

/**
 * What tells a stream apart from the vehicle's other streams when it has no
 * camera name: its UDP port ("UDP 5600"), or for RTSP and MJPEG the end of its
 * path ("RTSP cam", "MJPEG video"), else its host and port.
 */
export function streamPart(url: string): string | null {
  const udp = udpPort(url);
  if (udp) return udp;
  const m = /^(rtsps?|https?):\/\/(?:[^@/?#]*@)?([^/?#]*)([^?#]*)/i.exec(url);
  if (!m) return null;
  const seg = m[3].split("/").filter(Boolean).pop();
  let path = m[2];
  if (seg) {
    try {
      path = decodeURIComponent(seg);
    } catch {
      path = seg;
    }
  }
  if (!path) return null;
  return i18n.t(/^rtsp/i.test(m[1]) ? "videoName.rtsp" : "videoName.mjpeg", { path });
}

/** Two or more vehicles: then names on the HUD and videos tell them apart. */
export const manyVehicles = () => useFleet.getState().vehicles.length > 1;
