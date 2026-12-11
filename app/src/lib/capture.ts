// USB capture devices: webcams and HDMI/analog video grabbers (UVC, EasyCap
// and the like). The webview's own camera support opens them, so the OS
// capture stack (Media Foundation, AVFoundation, PipeWire/V4L2) hands frames
// straight to a <video>: nothing passes through the core, nothing is decoded
// here, and it works the same on Windows, macOS and Linux.
//
// A device is a source URL like any other, so it can be the main stream, a
// tile or a window of its own: `capture:?id=<deviceId>&name=<label>`, with
// optional `w`, `h` and `fps` for the format to ask for. The id is matched
// first; the name is the fallback, since some systems give a device a new
// id after a replug or a reboot.

export interface CaptureSpec {
  id: string;
  name: string;
  /** Width, height and frame rate to ask for (0: the device's best up to 1080p30). */
  w: number;
  h: number;
  fps: number;
}

export interface CaptureDevice {
  id: string;
  name: string;
}

const PREFIX = "capture:";

export const isCapture = (url: string) => url.startsWith(PREFIX);

export function captureUrl(dev: CaptureDevice, fmt?: { w?: number; h?: number; fps?: number }): string {
  const q = new URLSearchParams({ id: dev.id, name: dev.name });
  if (fmt?.w && fmt?.h) {
    q.set("w", String(fmt.w));
    q.set("h", String(fmt.h));
  }
  if (fmt?.fps) q.set("fps", String(fmt.fps));
  return `${PREFIX}?${q.toString()}`;
}

export function parseCapture(url: string): CaptureSpec | null {
  if (!isCapture(url)) return null;
  const q = new URLSearchParams(url.slice(PREFIX.length).replace(/^\?/, ""));
  const num = (k: string) => {
    const v = Number(q.get(k));
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  return { id: q.get("id") ?? "", name: q.get("name") ?? "", w: num("w"), h: num("h"), fps: num("fps") };
}

/** The same device in another format (`null` for the default). */
export function withFormat(url: string, fmt: { w: number; h: number; fps: number } | null): string {
  const c = parseCapture(url);
  if (!c) return url;
  return captureUrl(c, fmt ?? undefined);
}

export const hasCapture = () => typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

/** Video input devices. Names are empty until camera access was granted once. */
async function enumerate(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter((d) => d.kind === "videoinput");
}

const KNOWN_KEY = "mavcraft.captureDevices";

/** Devices seen with their names before, kept so they can be listed without opening a camera. */
function known(): CaptureDevice[] {
  try {
    const v = JSON.parse(localStorage.getItem(KNOWN_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((d) => typeof d?.id === "string" && typeof d?.name === "string") : [];
  } catch {
    return [];
  }
}

function remember(devs: CaptureDevice[]) {
  try {
    localStorage.setItem(KNOWN_KEY, JSON.stringify(devs));
  } catch {
    /* storage full or off: listing still works this session */
  }
}

/**
 * Capture devices with their names. Names (and in some webviews the ids)
 * only show once camera access was granted, which can mean an OS prompt and
 * the camera light coming on. So with `ask` (a user's click) access is asked
 * for if needed; without it, the devices seen last time are listed, as long
 * as any device is plugged in.
 */
export async function listCaptureDevices(ask: boolean): Promise<CaptureDevice[]> {
  if (!hasCapture()) return [];
  let devs = await enumerate();
  if (devs.length && devs.every((d) => !d.label)) {
    if (!ask) return known();
    const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    for (const t of s.getTracks()) t.stop();
    devs = await enumerate();
  }
  const out = devs.filter((d) => d.label && d.deviceId).map((d) => ({ id: d.deviceId, name: d.label }));
  if (out.length || devs.length === 0) remember(out);
  return out;
}

/** Note a device's current id and name after it opened (ids can change). */
export function rememberDevice(dev: CaptureDevice) {
  const k = known().filter((d) => d.id !== dev.id && d.name !== dev.name);
  remember([...k, dev]);
}

/** Formats offered for a device, from common ones it can do. */
export const CAPTURE_FORMATS = [
  { w: 3840, h: 2160, fps: 30 },
  { w: 1920, h: 1080, fps: 60 },
  { w: 1920, h: 1080, fps: 30 },
  { w: 1280, h: 720, fps: 60 },
  { w: 1280, h: 720, fps: 30 },
  { w: 720, h: 576, fps: 25 },
  { w: 720, h: 480, fps: 30 },
  { w: 640, h: 480, fps: 30 },
];

/** Constraints for opening device `id` in the format `c` asks for. */
export function constraints(c: CaptureSpec, id: string): MediaStreamConstraints {
  const video: MediaTrackConstraints = {
    deviceId: id ? { exact: id } : undefined,
    // Ask for the format picked, or the best up to 1080p30: an HDMI grabber
    // gives full HD, an analog one its PAL/NTSC size.
    width: { ideal: c.w || 1920 },
    height: { ideal: c.h || 1080 },
    frameRate: { ideal: c.fps || 30 },
    // No processing: the picture as the device sends it.
    resizeMode: "none",
  } as MediaTrackConstraints;
  return { video, audio: false };
}

/** The device id to open: the saved one if present, else one with the same name. */
export async function resolveDevice(c: CaptureSpec): Promise<string | null> {
  const devs = await enumerate();
  if (devs.some((d) => d.deviceId === c.id)) return c.id;
  const byName = devs.find((d) => d.label && d.label === c.name);
  if (byName) return byName.deviceId;
  // Names hidden (no access yet): try the saved id; the open fails if it's gone.
  if (devs.length && devs.every((d) => !d.label)) return c.id;
  return null;
}

/** A status code for a failed open, for the view and the drawer. */
export function captureError(e: unknown): string {
  const name = (e as { name?: string })?.name ?? "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "video.capture.denied";
    case "NotReadableError":
    case "AbortError":
      return "video.capture.busy";
    case "NotFoundError":
    case "OverconstrainedError":
      return "video.capture.notFound";
    default:
      return "video.capture.failed";
  }
}
