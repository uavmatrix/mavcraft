// Object tracking from the video: draw a box around something (or click it)
// and the vehicle's camera follows it (MAVLink camera protocol v2,
// MAV_CMD_CAMERA_TRACK_RECTANGLE / _POINT). Uses the stream's tap to aim
// binding (lib/tapAim.ts): the stream's vehicle and camera. Picture positions
// here are -1..1 from the centre, as tap to aim uses; the camera wants 0..1
// from the top left.
import i18n from "../i18n";
import { core, type CameraView, type PayloadView, type TrackKind } from "./core";
import { aiming, usePayload, send, sameRef, refOf } from "./payload";
import { useApp, type TapAimBinding } from "./store";
import { vehicleName } from "./fleet";
import { setTapAimBinding } from "./tapAim";

/** Size of a clicked spot sent to a point-tracking camera, screen pixels (its radius). */
export const POINT_RADIUS_PX = 24;
/** A drag shorter than this (screen pixels) is a click. */
export const DRAG_PX = 6;
/** Smallest box side sent, 0..1 of the picture. */
export const MIN_BOX = 0.01;

/** -1..1 from the centre to 0..1 from the top left. */
export const toUnit = (v: number) => Math.min(1, Math.max(0, (v + 1) / 2));

export type TrackParts = { ok: true; camera: CameraView } | { ok: false; why: "off" | "otherVehicle" | "noTracking" };

/** The camera a stream tracks with: the one picked for the stream, else the vehicle's first that can track. */
export function trackParts(b: TapAimBinding | undefined, view: PayloadView | null): TrackParts {
  if (!b) return { ok: false, why: "off" };
  if (!view || view.sysid !== b.sysid) return { ok: false, why: "otherVehicle" };
  const can = (c: CameraView) => c.protocol === "v2" && (c.can_track_point || c.can_track_rect);
  const camera = b.camera ? view.cameras.find((c) => sameRef(c, b.camera)) : view.cameras.find(can);
  if (!camera || !can(camera)) return { ok: false, why: "noTracking" };
  return { ok: true, camera };
}

export type TrackRequest =
  | { kind: "rectangle"; rect: [number, number, number, number] }
  | { kind: "point"; x: number; y: number; radius: number }
  | { kind: "needBox" }
  | null;

/**
 * What to ask the camera for, from a gesture on a picture `picW` pixels wide:
 * a drag from `a` to `b` (-1..1 from the centre) or a click (`b` null). A box
 * goes as a box, or as its centre and half its width to a camera that only
 * tracks points; a click goes as a point, or asks for a box from a camera
 * that only tracks boxes. Null: nothing to send.
 */
export function trackRequest(cam: Pick<CameraView, "can_track_point" | "can_track_rect">, a: { x: number; y: number }, b: { x: number; y: number } | null, picW: number): TrackRequest {
  if (b) {
    const x0 = toUnit(Math.min(a.x, b.x));
    const x1 = toUnit(Math.max(a.x, b.x));
    const y0 = toUnit(Math.min(a.y, b.y));
    const y1 = toUnit(Math.max(a.y, b.y));
    if (x1 - x0 < MIN_BOX || y1 - y0 < MIN_BOX) return null;
    if (cam.can_track_rect) return { kind: "rectangle", rect: [x0, y0, x1, y1] };
    if (cam.can_track_point) return { kind: "point", x: (x0 + x1) / 2, y: (y0 + y1) / 2, radius: Math.min(1, (x1 - x0) / 2) };
    return null;
  }
  if (cam.can_track_point) return { kind: "point", x: toUnit(a.x), y: toUnit(a.y), radius: picW > 0 ? Math.min(1, POINT_RADIUS_PX / picW) : 0 };
  if (cam.can_track_rect) return { kind: "needBox" };
  return null;
}

/** Start tracking on stream `url` from a gesture (see trackRequest). Says why in a toast when it can't. */
export async function trackFrom(url: string, a: { x: number; y: number }, b: { x: number; y: number } | null, picW: number): Promise<boolean> {
  const binding = useApp.getState().settings.videoTapAim[url];
  const parts = trackParts(binding, usePayload.getState().view);
  const warn = (key: string, o?: Record<string, string>) => (useApp.getState().toast("warn", i18n.t(key, { ...o })), false);
  if (!parts.ok) {
    if (parts.why === "off" || !binding) return false;
    return warn(`video.track.${parts.why}`, { name: vehicleName(binding.sysid) });
  }
  const { camera } = parts;
  const req = trackRequest(camera, a, b, picW);
  if (!req) return false;
  if (req.kind === "needBox") return warn("video.track.needBox");
  // Keep the pick, so the stream stays with this camera.
  if (!binding.camera) setTapAimBinding(url, { camera: refOf(camera) });
  const part = refOf(camera);
  return req.kind === "rectangle"
    ? send(aiming(() => core.cameraTrackRect(binding.sysid, part, ...req.rect)))
    : send(aiming(() => core.cameraTrackPoint(binding.sysid, part, req.x, req.y, req.radius)));
}

/** Stop tracking on stream `url`'s camera. */
export async function stopTracking(url: string): Promise<boolean> {
  const binding = useApp.getState().settings.videoTapAim[url];
  const parts = trackParts(binding, usePayload.getState().view);
  if (!binding || !parts.ok) return false;
  const part = refOf(parts.camera);
  return send(() => core.cameraStopTracking(binding.sysid, part));
}

export type TrackState =
  | { show: false }
  | {
      show: true;
      /** What to say on the chip. */
      state: "tracking" | "coasting" | "error" | "starting" | "noStatus";
      kind: TrackKind | null;
      /** Box or spot to draw, 0..1 from the top left; null when the camera doesn't report one. */
      rect: [number, number, number, number] | null;
      point: [number, number, number] | null;
      /** Started here: Stop is offered. Also offered when the camera tracks on its own. */
      ours: boolean;
    };

/** How long after a start without any status the chip says the camera reports nothing, ms. */
export const NO_STATUS_AFTER_MS = 2500;

/**
 * What the video shows for a camera's tracking: the box from the camera's
 * own status while it reports one, else what was started here. `sinceStart`
 * is ms since this app started tracking (null: unknown).
 */
export function trackState(c: CameraView | null, sinceStart: number | null): TrackState {
  const t = c?.tracking;
  if (!t) return { show: false };
  const img = t.image;
  if (img && (img.active || img.error)) {
    const state = img.error ? "error" : img.coasting ? "coasting" : "tracking";
    // An error after tracking ended keeps the chip but draws no box.
    const draw = img.active;
    return { show: true, state, kind: img.mode ?? t.requested, rect: draw ? img.rect : null, point: draw ? img.point : null, ours: true };
  }
  if (t.requested) {
    const state = sinceStart !== null && sinceStart < NO_STATUS_AFTER_MS ? "starting" : "noStatus";
    return { show: true, state, kind: t.requested, rect: null, point: null, ours: true };
  }
  return { show: false };
}
