import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { CameraView, PayloadView, TrackingView } from "./core";
import { usePayload } from "./payload";
import { useApp } from "./store";
import { NO_STATUS_AFTER_MS, POINT_RADIUS_PX, stopTracking, toUnit, trackFrom, trackParts, trackRequest, trackState } from "./camTrack";

const NONE: TrackingView = { requested: null, image: null, geo: null };

const camera = (over: Partial<CameraView> = {}): CameraView => ({
  comp: 1,
  device: 1,
  protocol: "v2",
  name: "",
  can_photo: true,
  can_video: true,
  has_modes: false,
  can_zoom: false,
  can_focus: false,
  mode: null,
  zoom: null,
  recording: false,
  recording_ms: 0,
  images: -1,
  settings: "none",
  storage: [],
  hfov: null,
  vfov: null,
  can_track_point: true,
  can_track_rect: true,
  can_track_geo: false,
  tracking: NONE,
  ...over,
});

const view = (cameras: CameraView[]): PayloadView => ({ sysid: 1, search: "done", gimbals: [], cameras });
const bind = { sysid: 1, gimbal: null, camera: null, fov: null };

beforeEach(() => {
  invoke.mockClear();
  useApp.getState().setSettings({ videoTapAim: {} });
  useApp.setState({ toasts: [] } as never);
});

describe("trackRequest", () => {
  const both = { can_track_point: true, can_track_rect: true };
  it("sends a drawn box as a box, corners in either order, 0..1 from the top left", () => {
    expect(trackRequest(both, { x: 0.5, y: 0 }, { x: -0.5, y: -0.5 }, 1000)).toEqual({ kind: "rectangle", rect: [0.25, 0.25, 0.75, 0.5] });
  });
  it("ignores slivers", () => {
    expect(trackRequest(both, { x: 0, y: 0 }, { x: 0.5, y: 0.01 }, 1000)).toBeNull();
  });
  it("sends a click as a point with a radius of a few pixels", () => {
    expect(trackRequest(both, { x: 0, y: 1 }, null, 1200)).toEqual({ kind: "point", x: 0.5, y: 1, radius: POINT_RADIUS_PX / 1200 });
  });
  it("turns a box into a point for a point-only camera, and asks a box-only camera for a box", () => {
    expect(trackRequest({ can_track_point: true, can_track_rect: false }, { x: -0.2, y: -0.2 }, { x: 0.2, y: 0.2 }, 1000)).toEqual({
      kind: "point",
      x: 0.5,
      y: 0.5,
      radius: expect.closeTo(0.1, 6),
    });
    expect(trackRequest({ can_track_point: false, can_track_rect: true }, { x: 0, y: 0 }, null, 1000)).toEqual({ kind: "needBox" });
  });
  it("clamps to the picture", () => {
    expect(toUnit(-3)).toBe(0);
    expect(toUnit(2)).toBe(1);
  });
});

describe("trackParts", () => {
  it("needs the stream's vehicle and a v2 camera that tracks", () => {
    expect(trackParts(undefined, view([camera()]))).toEqual({ ok: false, why: "off" });
    expect(trackParts({ ...bind, sysid: 2 }, view([camera()]))).toEqual({ ok: false, why: "otherVehicle" });
    expect(trackParts(bind, view([camera({ can_track_point: false, can_track_rect: false })]))).toEqual({ ok: false, why: "noTracking" });
    expect(trackParts(bind, view([camera({ protocol: "v1" })]))).toEqual({ ok: false, why: "noTracking" });
  });
  it("picks the first camera that tracks, or the one picked for the stream", () => {
    const plain = camera({ comp: 100, device: 0, can_track_point: false, can_track_rect: false });
    const tracker = camera({ comp: 1, device: 1 });
    const p = trackParts(bind, view([plain, tracker]));
    expect(p.ok && p.camera.comp).toBe(1);
    expect(trackParts({ ...bind, camera: { comp: 100, device: 0 } }, view([plain, tracker]))).toEqual({ ok: false, why: "noTracking" });
  });
});

describe("trackFrom and stopTracking", () => {
  it("sends a box to the stream's camera and keeps the camera for the stream", async () => {
    usePayload.setState({ view: view([camera()]) });
    useApp.getState().setSettings({ videoTapAim: { u: { ...bind } } });
    expect(await trackFrom("u", { x: -1, y: -1 }, { x: 0, y: 0 }, 800)).toBe(true);
    expect(invoke).toHaveBeenCalledWith("camera_track_rect", { expect: 1, part: { comp: 1, device: 1 }, x0: 0, y0: 0, x1: 0.5, y1: 0.5 });
    expect(useApp.getState().settings.videoTapAim.u.camera).toEqual({ comp: 1, device: 1 });
    expect(await stopTracking("u")).toBe(true);
    expect(invoke).toHaveBeenCalledWith("camera_stop_tracking", { expect: 1, part: { comp: 1, device: 1 } });
  });
  it("says why when the camera can't take a click", async () => {
    usePayload.setState({ view: view([camera({ can_track_point: false })]) });
    useApp.getState().setSettings({ videoTapAim: { u: { ...bind } } });
    expect(await trackFrom("u", { x: 0, y: 0 }, null, 800)).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith("camera_track_point", expect.anything());
    expect(useApp.getState().toasts.at(-1)?.text).toMatch(/box/i);
  });
});

describe("trackState", () => {
  it("draws the camera's own box while it reports one", () => {
    const img = { active: true, error: false, coasting: true, mode: "rectangle" as const, point: null, rect: [0.1, 0.1, 0.3, 0.3] as [number, number, number, number], drawn_in_video: false, age_ms: 0 };
    const s = trackState(camera({ tracking: { requested: null, image: img, geo: null } }), null);
    expect(s).toMatchObject({ show: true, state: "coasting", rect: [0.1, 0.1, 0.3, 0.3] });
  });
  it("an error after tracking ended keeps the chip but draws no box", () => {
    const img = { active: false, error: true, coasting: false, mode: "rectangle" as const, point: null, rect: [0.1, 0.1, 0.3, 0.3] as [number, number, number, number], drawn_in_video: false, age_ms: 0 };
    const s = trackState(camera({ tracking: { requested: "rectangle", image: img, geo: null } }), null);
    expect(s).toMatchObject({ show: true, state: "error", rect: null, point: null });
  });
  it("without a status: starting, then sent with no status; nothing once stopped", () => {
    const c = camera({ tracking: { requested: "point", image: null, geo: null } });
    expect(trackState(c, 100)).toMatchObject({ show: true, state: "starting", rect: null });
    expect(trackState(c, NO_STATUS_AFTER_MS + 1)).toMatchObject({ show: true, state: "noStatus" });
    expect(trackState(camera(), null)).toEqual({ show: false });
    expect(trackState(null, null)).toEqual({ show: false });
  });
});
