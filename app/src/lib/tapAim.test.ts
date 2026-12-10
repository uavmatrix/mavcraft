import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { CameraView, GimbalView, PayloadView } from "./core";
import { usePayload } from "./payload";
import { useApp } from "./store";
import { aimAt, contentBox, fovFor, imagePoint, setTapAim, vfovFrom } from "./tapAim";

const gimbal = (over: Partial<GimbalView> = {}): GimbalView => ({
  comp: 1,
  device: 1,
  protocol: "v2",
  pitch_min: -90,
  pitch_max: 30,
  yaw_min: -160,
  yaw_max: 160,
  has_pitch: true,
  has_yaw: true,
  can_retract: false,
  can_neutral: false,
  can_lock: false,
  pitch: -20,
  yaw: 0,
  locked: false,
  retracted: false,
  controller: null,
  ...over,
});

const camera = (over: Partial<CameraView> = {}): CameraView => ({
  comp: 100,
  device: 0,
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
  ...over,
});

const view = (gimbals: GimbalView[], cameras: CameraView[] = []): PayloadView => ({ sysid: 1, search: "done", gimbals, cameras });

beforeEach(() => {
  invoke.mockClear();
  useApp.getState().setSettings({ videoTapAim: [], tapAimFov: null });
});

describe("contentBox", () => {
  const el = { left: 0, top: 0, width: 1000, height: 500 };
  it("letterboxes a 4:3 picture in a wide box", () => {
    const c = contentBox(el, 640, 480, "contain");
    expect(c.width).toBeCloseTo(666.667, 2);
    expect(c.height).toBeCloseTo(500);
    expect(c.left).toBeCloseTo(166.667, 2);
    expect(c.top).toBeCloseTo(0);
  });
  it("crops with cover and fills otherwise", () => {
    const c = contentBox(el, 500, 500, "cover");
    expect(c.width).toBe(1000);
    expect(c.top).toBe(-250);
    expect(contentBox(el, 640, 480, "fill")).toBe(el);
    expect(contentBox(el, 0, 0, "contain")).toBe(el);
  });
});

describe("imagePoint", () => {
  const pic = { left: 100, top: 50, width: 200, height: 100 };
  it("maps the picture to -1..1 from its centre", () => {
    expect(imagePoint(200, 100, pic)).toEqual({ x: 0, y: 0 });
    expect(imagePoint(300, 50, pic)).toEqual({ x: 1, y: -1 });
    expect(imagePoint(150, 125, pic)).toEqual({ x: -0.5, y: 0.5 });
  });
  it("ignores clicks on the black bars", () => {
    expect(imagePoint(90, 100, pic)).toBeNull();
    expect(imagePoint(200, 151, pic)).toBeNull();
  });
});

describe("field of view", () => {
  it("derives the vertical from the picture's shape", () => {
    expect(vfovFrom(90, 1)).toBeCloseTo(90);
    expect(vfovFrom(70, 16 / 9)).toBeCloseTo(43.0, 1);
  });
  it("prefers a picked value, then the camera's, then 70°", () => {
    const cam = camera({ hfov: 62, vfov: 37 });
    expect(fovFor(cam, null, 16 / 9)).toEqual({ hfov: 62, vfov: 37, fromCamera: true });
    expect(fovFor(cam, 90, 1).hfov).toBe(90);
    expect(fovFor(camera(), null, 1)).toMatchObject({ hfov: 70, fromCamera: false });
    expect(fovFor(null, null, 1).vfov).toBeCloseTo(70);
  });
});

describe("aimAt", () => {
  it("sends the spot and field of view to the core", async () => {
    usePayload.setState({ view: view([gimbal()], [camera({ hfov: 60, vfov: 40 })]) });
    await aimAt(0.5, -0.25, 1.5);
    expect(invoke).toHaveBeenCalledWith("gimbal_aim_image", { part: { comp: 1, device: 1 }, x: 0.5, y: -0.25, hfov: 60, vfov: 40 });
  });
  it("refuses without a gimbal or its attitude, and says why", async () => {
    const toast = vi.spyOn(useApp.getState(), "toast");
    usePayload.setState({ view: view([]) });
    expect(await aimAt(0, 0, 1)).toBe(false);
    usePayload.setState({ view: view([gimbal({ pitch: null })]) });
    expect(await aimAt(0, 0, 1)).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith("gimbal_aim_image", expect.anything());
    expect(toast).toHaveBeenCalledTimes(2);
  });
});

describe("setTapAim", () => {
  it("turns it on and off per stream", () => {
    setTapAim("rtsp://a", true);
    setTapAim("udp://b", true);
    setTapAim("rtsp://a", false);
    expect(useApp.getState().settings.videoTapAim).toEqual(["udp://b"]);
  });
});
