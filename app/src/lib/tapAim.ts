// Tap to aim: click a spot on a video and the gimbal turns so that spot comes
// to the centre of the picture. Turned on per stream from the video menu. The
// spot becomes an offset from the picture's centre (-1..1); the core turns
// that and the camera's field of view into a new pitch and yaw from where the
// gimbal points now.
import i18n from "../i18n";
import { core, type CameraView, type GimbalView, type PartRef, type PayloadView } from "./core";
import { aiming, usePayload, send, sameRef, refOf } from "./payload";
import { useApp, type TapAimBinding } from "./store";
import { useFleet, vehicleName } from "./fleet";

/** Horizontal field of view used when the camera doesn't report one, degrees. */
export const DEFAULT_HFOV = 70;
/** Field of view choices in the menu, degrees (horizontal). */
export const FOV_CHOICES = [30, 45, 60, 70, 80, 90, 110];

/** The vehicle the app works with now: the fleet's active one, else the one the payload state is for. */
export function activeSysid(): number | null {
  return useFleet.getState().vehicles.find((v) => v.active)?.sysid ?? usePayload.getState().view?.sysid ?? null;
}

/**
 * Turn tap to aim on or off for stream `url`. Turning it on ties the stream
 * to the active vehicle: a tap never moves another vehicle's gimbal.
 */
export function setTapAim(url: string, on: boolean) {
  const s = useApp.getState();
  const { [url]: _, ...rest } = s.settings.videoTapAim;
  const sysid = activeSysid();
  if (!on || sysid === null) return s.setSettings({ videoTapAim: rest });
  s.setSettings({ videoTapAim: { ...rest, [url]: { sysid, gimbal: null, camera: null, fov: null } } });
}

/** Change what stream `url` aims with: its gimbal, camera or field of view. */
export function setTapAimBinding(url: string, p: Partial<TapAimBinding>) {
  const s = useApp.getState();
  const b = s.settings.videoTapAim[url];
  if (b) s.setSettings({ videoTapAim: { ...s.settings.videoTapAim, [url]: { ...b, ...p } } });
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Where the picture is drawn inside a media element's box: the whole box when
 * stretched to fill it, else letterboxed ("contain") or cropped ("cover") to
 * the picture's own shape `w` x `h`.
 */
export function contentBox(el: Box, w: number, h: number, fit: string): Box {
  if (!(w > 0 && h > 0 && el.width > 0 && el.height > 0) || (fit !== "contain" && fit !== "cover")) return el;
  const scale = fit === "contain" ? Math.min(el.width / w, el.height / h) : Math.max(el.width / w, el.height / h);
  const width = w * scale;
  const height = h * scale;
  return { left: el.left + (el.width - width) / 2, top: el.top + (el.height - height) / 2, width, height };
}

/** A click at `cx`, `cy` as -1..1 from the picture's centre (right and down positive), or null outside it. */
export function imagePoint(cx: number, cy: number, pic: Box): { x: number; y: number } | null {
  if (!(pic.width > 0 && pic.height > 0)) return null;
  const x = ((cx - pic.left) / pic.width) * 2 - 1;
  const y = ((cy - pic.top) / pic.height) * 2 - 1;
  if (x < -1 || x > 1 || y < -1 || y > 1) return null;
  return { x, y };
}

/** The vertical field of view that goes with a horizontal one on a picture of aspect `aspect` (width / height). */
export function vfovFrom(hfov: number, aspect: number): number {
  const r = (hfov * Math.PI) / 360;
  return (2 * Math.atan(Math.tan(r) / aspect) * 180) / Math.PI;
}

/**
 * The field of view to aim with: the one picked in the menu, else the
 * camera's own, else DEFAULT_HFOV. A horizontal-only choice gets its vertical
 * part from the picture's shape.
 */
export function fovFor(camera: CameraView | null, picked: number | null, aspect: number): { hfov: number; vfov: number; fromCamera: boolean } {
  if (picked === null && camera?.hfov && camera.vfov) return { hfov: camera.hfov, vfov: camera.vfov, fromCamera: true };
  const hfov = picked ?? DEFAULT_HFOV;
  return { hfov, vfov: vfovFrom(hfov, aspect > 0 ? aspect : 16 / 9), fromCamera: false };
}

/** The media element in a video area and where its picture is drawn on screen. */
export function pictureOf(area: HTMLElement): Box | null {
  const el = area.querySelector<HTMLElement>("canvas, video, img");
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const [w, h] =
    el instanceof HTMLVideoElement
      ? [el.videoWidth, el.videoHeight]
      : el instanceof HTMLImageElement
        ? [el.naturalWidth, el.naturalHeight]
        : [(el as HTMLCanvasElement).width, (el as HTMLCanvasElement).height];
  return contentBox({ left: r.left, top: r.top, width: r.width, height: r.height }, w, h, getComputedStyle(el).objectFit);
}

export type AimParts =
  | { ok: true; gimbal: GimbalView; camera: CameraView | null }
  | { ok: false; why: "off" | "otherVehicle" | "noGimbal" };

/**
 * The gimbal and camera a stream's taps drive. Only on the vehicle the stream
 * was tied to, and only while that vehicle's payload is what the core shows;
 * a gimbal or camera picked for the stream must still be there. Unpicked, the
 * vehicle's first ones.
 */
export function aimParts(b: TapAimBinding | undefined, view: PayloadView | null): AimParts {
  if (!b) return { ok: false, why: "off" };
  if (!view || view.sysid !== b.sysid) return { ok: false, why: "otherVehicle" };
  const gimbal = b.gimbal ? view.gimbals.find((g) => sameRef(g, b.gimbal)) : view.gimbals[0];
  if (!gimbal) return { ok: false, why: "noGimbal" };
  const camera = (b.camera ? view.cameras.find((c) => sameRef(c, b.camera)) : view.cameras[0]) ?? null;
  return { ok: true, gimbal, camera };
}

/** Aim stream `url`'s gimbal at spot `x`, `y` (-1..1) of a picture of aspect `aspect`. Says why in a toast when it can't. */
export async function aimAt(url: string, x: number, y: number, aspect: number): Promise<boolean> {
  const b = useApp.getState().settings.videoTapAim[url];
  const parts = aimParts(b, usePayload.getState().view);
  const warn = (key: string, o?: Record<string, string>) => (useApp.getState().toast("warn", i18n.t(key, { ...o })), false);
  if (!parts.ok) {
    if (parts.why === "off" || !b) return false;
    return warn(`video.tapAim.${parts.why}`, { name: vehicleName(b.sysid) });
  }
  const { gimbal, camera } = parts;
  if (gimbal.pitch === null && gimbal.protocol === "v2") return warn("video.tapAim.noAttitude");
  // Keep the pick, so the stream stays with this gimbal and camera.
  if (!b.gimbal || (!b.camera && camera)) setTapAimBinding(url, { gimbal: refOf(gimbal), camera: camera ? refOf(camera) : null });
  const { hfov, vfov } = fovFor(camera, b.fov, aspect);
  const part: PartRef = refOf(gimbal);
  return send(aiming(() => core.gimbalAimImage(part, x, y, hfov, vfov)));
}
